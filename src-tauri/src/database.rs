pub mod async_questions;
pub mod automation_triggers;
pub mod agent_control;
pub mod message_delivery;
pub mod mcp_connector;
mod mcp_project_approvals;
pub mod delegated_tasks;
pub mod delegation_tasks;
pub mod follow_ups;
pub mod hermes;
pub mod custom_acp;
pub mod provider_accounts;
pub(crate) mod local_sessions;
pub mod chat_fork;
pub mod side_chat;
pub mod provider_switch;
pub(crate) mod context_handoff;
mod delegation;
pub mod pr_watch;
pub mod turn_diffs;
pub mod mobile_push;
pub mod queued_turns;
pub mod restart_resumes;
#[cfg(windows)]
mod project_script_paths;
#[cfg(unix)]
pub(crate) mod daemon_closes;
mod layout_closes;
mod lifecycle_worktrees;

/// Merge every session row matching `group` (an `agent_chat_sessions`
/// predicate over `?1 = key`) into `survivor` (`?2`), which must match it
/// too: identity, config, transcript and per-chat state move onto the
/// survivor, then the other rows are deleted. Returns what the caller must
/// clean up outside SQLite once the transaction commits.
fn merge_agent_chat_session_rows(
    tx: &rusqlite::Transaction<'_>,
    group: &str,
    key: &str,
    survivor: &str,
) -> Result<AgentChatSessionCleanup, String> {
    // Capture every external resource owned by rows that the FK cascade is
    // about to remove. Git refs and chat images live outside SQLite, so the
    // caller must delete them after this transaction commits.
    let removed_sessions = {
        let mut statement = tx
            .prepare(
                &format!("SELECT thread_id, cwd FROM agent_chat_sessions
                 WHERE {group} AND thread_id != ?2"),
            )
            .map_err(|e| format!("Failed to prepare duplicate-session cleanup: {e}"))?;
        let sessions = statement
            .query_map(params![key, survivor], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, Option<String>>(1)?))
            })
            .map_err(|e| format!("Failed to read duplicate-session cleanup: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to collect duplicate-session cleanup: {e}"))?;
        sessions
    };
    let mut cleanup = AgentChatSessionCleanup {
        survivor: survivor.to_string(),
        thread_ids: removed_sessions
            .iter()
            .map(|(thread_id, _)| thread_id.clone())
            .collect(),
        ..AgentChatSessionCleanup::default()
    };
    let mut repo_paths = removed_sessions
        .iter()
        .filter_map(|(thread_id, cwd)| {
            cwd.as_ref().map(|cwd| (thread_id.clone(), cwd.clone()))
        })
        .collect::<HashSet<_>>();
    let mut checkpoint_refs = HashSet::new();
    for (thread_id, _) in &removed_sessions {
        let mut turn_statement = tx
            .prepare(
                "SELECT repo_path, ref_name FROM agent_chat_turn_checkpoints
                 WHERE thread_id = ?1",
            )
            .map_err(|e| format!("Failed to prepare turn-checkpoint cleanup: {e}"))?;
        let turn_refs = turn_statement
            .query_map(params![thread_id], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .map_err(|e| format!("Failed to read turn-checkpoint cleanup: {e}"))?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to collect turn-checkpoint cleanup: {e}"))?;
        for (repo_path, ref_name) in turn_refs {
            repo_paths.insert((thread_id.clone(), repo_path.clone()));
            checkpoint_refs.insert((repo_path, ref_name));
        }
        let legacy_ref = tx
            .query_row(
                "SELECT repo_path, ref_name FROM agent_chat_checkpoints
                 WHERE thread_id = ?1",
                params![thread_id],
                |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)),
            )
            .optional()
            .map_err(|e| format!("Failed to read run-checkpoint cleanup: {e}"))?;
        if let Some((repo_path, ref_name)) = legacy_ref {
            repo_paths.insert((thread_id.clone(), repo_path.clone()));
            checkpoint_refs.insert((repo_path, ref_name));
        }
    }
    cleanup.repo_paths = repo_paths.into_iter().collect();
    cleanup.checkpoint_refs = checkpoint_refs.into_iter().collect();
    cleanup.thread_ids.sort();
    cleanup.repo_paths.sort();
    cleanup.checkpoint_refs.sort();
    // Merge identity + config fields onto the survivor: keep the
    // earliest created_at, and carry forward any non-null title /
    // per-thread config (model / effort / context_window /
    // permission_mode / fast_mode) across the whole set. For a resume the
    // survivor is the freshly minted thread whose config columns are still
    // NULL — so
    // without this backfill the user's persisted per-thread model /
    // effort / context / permission-mode / speed selection would be lost
    // when the original row is DELETEd below. Each config column
    // prefers the survivor's own non-null value, then the
    // most-recently-active non-null value across the group.
    // `sdk_session_id` is backfilled the same way: a reopened Claude chat
    // learns its own only on its first turn, and history lists only rows
    // that have one.
    tx.execute(
        &format!("UPDATE agent_chat_sessions
             SET created_at = COALESCE(
                 (SELECT MIN(created_at) FROM agent_chat_sessions
                  WHERE {group}),
                 created_at
             ),
             sdk_session_id = COALESCE(
                 sdk_session_id,
                 (SELECT sdk_session_id FROM agent_chat_sessions
                  WHERE {group} AND sdk_session_id IS NOT NULL
                  ORDER BY last_active_at DESC, thread_id DESC LIMIT 1)
             ),
             codex_tool_catalog_key = CASE WHEN sdk_session_id IS NULL THEN
                 (SELECT codex_tool_catalog_key FROM agent_chat_sessions
                  WHERE {group} AND sdk_session_id IS NOT NULL
                  ORDER BY last_active_at DESC, thread_id DESC LIMIT 1)
                 ELSE codex_tool_catalog_key END,
             title = COALESCE(
                 title,
                 (SELECT title FROM agent_chat_sessions
                  WHERE {group} AND title IS NOT NULL
                  ORDER BY last_active_at DESC LIMIT 1)
             ),
             model = COALESCE(
                 model,
                 (SELECT model FROM agent_chat_sessions
                  WHERE {group} AND model IS NOT NULL
                  ORDER BY last_active_at DESC LIMIT 1)
             ),
             effort = COALESCE(
                 effort,
                 (SELECT effort FROM agent_chat_sessions
                  WHERE {group} AND effort IS NOT NULL
                  ORDER BY last_active_at DESC LIMIT 1)
             ),
             context_window = COALESCE(
                 context_window,
                 (SELECT context_window FROM agent_chat_sessions
                  WHERE {group} AND context_window IS NOT NULL
                  ORDER BY last_active_at DESC LIMIT 1)
             ),
             permission_mode = COALESCE(
                 permission_mode,
                 (SELECT permission_mode FROM agent_chat_sessions
                  WHERE {group} AND permission_mode IS NOT NULL
                  ORDER BY last_active_at DESC LIMIT 1)
             ),
             service_tier = COALESCE(
                 service_tier,
                 CASE WHEN fast_mode IS NOT NULL
                      THEN CASE WHEN fast_mode = 1 THEN 'fast' ELSE 'default' END END,
                 (SELECT COALESCE(service_tier,
                     CASE WHEN fast_mode = 1 THEN 'fast' ELSE 'default' END)
                  FROM agent_chat_sessions
                  WHERE {group} AND (service_tier IS NOT NULL OR fast_mode IS NOT NULL)
                  ORDER BY last_active_at DESC LIMIT 1)
             ),
             fast_mode = COALESCE(
                 fast_mode,
                 (SELECT fast_mode FROM agent_chat_sessions
                  WHERE {group} AND fast_mode IS NOT NULL
                  ORDER BY last_active_at DESC LIMIT 1),
                 0
             )
         WHERE thread_id = ?2"),
        params![key, survivor],
    )
    .map_err(|e| format!("Failed to merge duplicate sessions: {e}"))?;
    // Move persisted messages from the non-survivors onto the
    // survivor BEFORE the DELETE — otherwise ON DELETE CASCADE
    // wipes the transcript history of the prior thread_ids whose
    // messages we want to keep visible after resume.
    tx.execute(
        &format!("UPDATE agent_chat_messages
         SET thread_id = ?2
         WHERE thread_id IN (
             SELECT thread_id FROM agent_chat_sessions
             WHERE {group} AND thread_id != ?2
         )"),
        params![key, survivor],
    )
    .map_err(|e| format!("Failed to migrate duplicate session messages: {e}"))?;
    turn_diffs::move_to_thread(
        tx,
        &format!("thread_id IN (
             SELECT thread_id FROM agent_chat_sessions
             WHERE {group} AND thread_id != ?2
         )"),
        params![key, survivor],
    )?;
    queued_turns::move_to_thread(
        tx,
        &format!("thread_id IN (
             SELECT thread_id FROM agent_chat_sessions
             WHERE {group} AND thread_id != ?2
         )"),
        params![key, survivor],
    )?;
    // Per-chat feature state with no transcript of its own: a pending
    // provider-switch handoff, a pull-request watch, fork lineage, and
    // the follow-up tasks a chat started. Rows keyed to a merged-away
    // thread would cascade away or be swept as orphans.
    let merged = &cleanup.thread_ids;
    provider_switch::move_to_thread(tx, merged, survivor)?;
    pr_watch::move_to_thread(tx, merged, survivor)?;
    chat_fork::move_to_thread(tx, merged, survivor)?;
    side_chat::move_to_thread(tx, merged, survivor)?;
    follow_ups::move_to_thread(tx, merged, survivor)?;
    message_delivery::move_to_thread(tx, merged, survivor)?;
    // Delete the non-survivors.
    tx.execute(
        &format!("DELETE FROM agent_chat_sessions
         WHERE {group} AND thread_id != ?2"),
        params![key, survivor],
    )
    .map_err(|e| format!("Failed to drop duplicate sessions: {e}"))?;
    Ok(cleanup)
}

fn agent_chat_session(conn: &Connection, thread_id: &str) -> Option<AgentChatSessionRecord> {
        conn.query_row(
            "SELECT thread_id, sdk_session_id, workspace_id, cwd, provider, title, created_at, last_active_at, model, effort, context_window, permission_mode, fast_mode, (SELECT i.provider FROM agent_chat_local_imports i WHERE i.thread_id=agent_chat_sessions.thread_id), COALESCE(service_tier, CASE WHEN fast_mode = 1 THEN 'fast' ELSE 'default' END), codex_tool_catalog_key
             FROM agent_chat_sessions WHERE thread_id = ?1",
            params![thread_id],
            |row| {
                Ok(AgentChatSessionRecord {
                    imported_from: row.get(13)?,
                    thread_id: row.get(0)?,
                    sdk_session_id: row.get(1)?,
                    workspace_id: row.get(2)?,
                    cwd: row.get(3)?,
                    provider: row.get(4)?,
                    title: row.get(5)?,
                    created_at: row.get(6)?,
                    last_active_at: row.get(7)?,
                    model: row.get(8)?,
                    effort: row.get(9)?,
                    context_window: row.get(10)?,
                    permission_mode: row.get(11)?,
                    fast_mode: row.get::<_, Option<i64>>(12)?.unwrap_or(0) != 0,
                    service_tier: row.get(14)?,
                    codex_tool_catalog_key: row.get(15)?,
                })
            },
        )
        .ok()
}


use rusqlite::{params, params_from_iter, types::Value, Connection, OptionalExtension};
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::time::{Duration, Instant};

const SCHEMA_VERSION: u32 = 25;
/// An already-running host must renew its account proof. If another process
/// rejects the token while SQLite cannot write, its browser access expires.
pub(crate) const ACCOUNT_AUTH_VERIFICATION_TTL: Duration = Duration::from_secs(60);

pub struct DatabaseStore {
    conn: Mutex<Connection>,
    rejected_auth_records: Mutex<HashSet<Vec<u8>>>,
    // Browser sessions cannot trust a cached account merely because its
    // encrypted token survived a prior process. Proof is process-local and
    // expires, so failed durable 401 revocation also suspends running peers.
    verified_account_auth_records: Mutex<HashMap<Vec<u8>, Instant>>,
}

pub(crate) const REVIEWED_PROJECT_CHANGED: &str =
    "The reviewed project changed. Reopen Settings and review the scripts again.";

pub(crate) struct ReviewedProjectRoot {
    path: PathBuf,
    directory: std::fs::File,
}

impl ReviewedProjectRoot {
    #[cfg(unix)]
    fn open(path: PathBuf) -> std::io::Result<Self> {
        let directory = cap_std::fs::Dir::open_ambient_dir(&path, cap_std::ambient_authority())?;
        Ok(Self { path, directory: directory.into_std_file() })
    }

    #[cfg(windows)]
    fn open(path: PathBuf) -> std::io::Result<Self> {
        use std::os::windows::fs::{MetadataExt, OpenOptionsExt};
        use windows_sys::Win32::Storage::FileSystem::{
            FILE_ATTRIBUTE_REPARSE_POINT, FILE_FLAG_BACKUP_SEMANTICS, FILE_FLAG_OPEN_REPARSE_POINT,
            FILE_READ_ATTRIBUTES, FILE_SHARE_DELETE, FILE_SHARE_READ, FILE_SHARE_WRITE,
        };

        // Settings keeps this identity available while open. A replaceable
        // handle lets the user move the directory without inheriting consent.
        let directory = std::fs::OpenOptions::new()
            .access_mode(FILE_READ_ATTRIBUTES)
            .share_mode(FILE_SHARE_READ | FILE_SHARE_WRITE | FILE_SHARE_DELETE)
            .custom_flags(FILE_FLAG_BACKUP_SEMANTICS | FILE_FLAG_OPEN_REPARSE_POINT)
            .open(&path)?;
        let metadata = directory.metadata()?;
        if !metadata.is_dir() || metadata.file_attributes() & FILE_ATTRIBUTE_REPARSE_POINT != 0 {
            return Err(std::io::Error::other(REVIEWED_PROJECT_CHANGED));
        }
        Ok(Self { path, directory })
    }

    pub(crate) fn path(&self) -> &Path {
        &self.path
    }

    fn identity(&self) -> Option<ProjectDirectoryId> {
        ProjectDirectoryId::from_file(&self.directory)
    }

    pub(crate) fn matches_path(&self, path: &Path) -> bool {
        let Some(expected) = self.identity() else {
            return false;
        };
        dunce::canonicalize(path).is_ok_and(|current| {
            current == self.path
                && Self::open(current).ok().and_then(|root| root.identity()) == Some(expected)
        })
    }
}

#[cfg(unix)]
#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Copy)]
pub(crate) struct ProjectDirectoryId {
    device: u64,
    inode: u64,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    created: Option<std::time::Duration>,
}

#[cfg(unix)]
impl ProjectDirectoryId {
    pub(crate) fn from_file(directory: &std::fs::File) -> Option<Self> {
        use std::os::unix::fs::MetadataExt;
        let metadata = directory.metadata().ok()?;
        metadata.is_dir().then(|| Self {
            device: metadata.dev(),
            inode: metadata.ino(),
            created: metadata.created().ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()),
        })
    }
}

#[cfg(windows)]
#[derive(Serialize, Deserialize, PartialEq, Eq, Clone, Copy)]
pub(crate) struct ProjectDirectoryId {
    volume: u64,
    file_id: [u8; 16],
    created: u64,
}

#[cfg(windows)]
impl ProjectDirectoryId {
    pub(crate) fn from_file(directory: &std::fs::File) -> Option<Self> {
        use std::os::windows::fs::MetadataExt;
        let metadata = directory.metadata().ok()?;
        if !metadata.is_dir() {
            return None;
        }
        let (volume, file_id) = crate::windows_file_id::file_id(directory).ok()?;
        Some(Self { volume, file_id: file_id.to_le_bytes(), created: metadata.creation_time() })
    }
}

#[derive(Serialize, Deserialize)]
struct ReviewedProjectScripts {
    #[serde(flatten)]
    scripts: ProjectScripts,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    reviewed_directory: Option<ProjectDirectoryId>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct RecentProject {
    pub path: String,
    pub name: String,
    pub last_opened_at: String,
}

/// Persisted record for an agent-chat session so the history dropdown
/// can reopen prior chats after the app restarts. One row per pane's
/// lifetime thread_id; `sdk_session_id` carries the provider-native id used
/// for resume. Codex also stores the catalog binding that must accompany it.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentChatSessionRecord {
    pub thread_id: String,
    pub sdk_session_id: Option<String>,
    /// Catalog bound to a Codex thread's persisted dynamic tools and checkout.
    /// Older rows have no key and must start a fresh native thread.
    #[serde(default)]
    pub codex_tool_catalog_key: Option<String>,
    /// Original provider for a locally imported conversation.
    #[serde(default)]
    pub imported_from: Option<String>,
    pub workspace_id: String,
    pub cwd: Option<String>,
    pub provider: String,
    pub title: Option<String>,
    pub created_at: String,
    pub last_active_at: String,
    /// Per-thread model id the pane was last configured with. Persisted
    /// so a pane reopened after an app restart re-seeds the user's chosen
    /// model instead of falling back to the provider default, and so the
    /// backend auto-resume path (`ensure_live_session`) restarts the SDK
    /// session with the same model. `None` for legacy rows created before
    /// this column existed.
    #[serde(default)]
    pub model: Option<String>,
    /// Per-thread reasoning / effort level (Claude: session-scoped).
    #[serde(default)]
    pub effort: Option<String>,
    /// Per-thread context-window selection (Claude `"1m"` etc.).
    #[serde(default)]
    pub context_window: Option<String>,
    /// Per-thread permission mode (`default` / `acceptEdits` / …).
    #[serde(default)]
    pub permission_mode: Option<String>,
    /// Per-thread premium speed-tier choice. A missing database value maps to
    /// `false` for rows created before this column existed.
    #[serde(default)]
    pub fast_mode: bool,
    #[serde(default = "standard_service_tier")]
    pub service_tier: String,
}

fn standard_service_tier() -> String {
    "default".into()
}

/// Lightweight provider-neutral conversation row used by the composer's
/// `@session:` picker. Unlike the history dropdown this is not a resume
/// surface: sessions only need human-visible transcript prose, not a live
/// provider cursor. That lets completed conversations remain attachable even
/// if their provider-side resume record has disappeared.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentChatSessionMention {
    pub thread_id: String,
    pub workspace_id: String,
    pub cwd: Option<String>,
    pub provider: String,
    pub title: Option<String>,
    pub last_active_at: String,
    pub preview: String,
    pub message_count: u32,
}

/// One safe transcript entry for a session handoff. The backing FTS table
/// deliberately contains only user messages and top-level assistant prose;
/// tool output, hidden reasoning, requests, and subagent internals never enter
/// this shape.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentChatVisibleMessage {
    pub role: String,
    pub content: String,
}

/// One cursor-addressable safe conversation message returned by the Codemux
/// history tools. This is deliberately sourced from `agent_chat_search`, so
/// hidden reasoning, tool payloads, requests, and subagent internals cannot
/// leak through the on-demand handoff path either.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentChatHistoryMessage {
    pub message_id: i64,
    pub role: String,
    pub content: String,
    pub created_at: String,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentChatHistoryPage {
    pub conversation_id: String,
    pub title: Option<String>,
    pub provider: String,
    pub messages: Vec<AgentChatHistoryMessage>,
    pub next_cursor: Option<i64>,
    pub total_visible_messages: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentChatHistorySearchHit {
    pub message_id: i64,
    pub role: String,
    pub snippet: String,
    pub created_at: String,
}

/// Result of [`DatabaseStore::list_agent_chat_messages_tail`]: the newest
/// whole turns of a thread as `(id, payload, created_at_ms)` triples
/// (ascending), plus what the caller needs to decide whether to backfill.
#[derive(Debug, Clone, PartialEq)]
pub struct AgentChatTail {
    pub rows: Vec<(i64, String, i64)>,
    /// Rows the thread holds in total, so the caller can size its backfill.
    pub total_rows: i64,
    /// `rows` is the entire thread; nothing older exists.
    pub complete: bool,
}

/// `SELECT` every row of `thread_id` with `id > after_id`, ascending. Served
/// entirely by `idx_agent_chat_messages_thread(thread_id, id)`.
fn query_agent_chat_rows(
    conn: &Connection,
    thread_id: &str,
    after_id: i64,
) -> rusqlite::Result<Vec<(i64, String, i64)>> {
    let mut stmt = conn.prepare(
        "SELECT id, payload,
                CAST((julianday(created_at) - 2440587.5) * 86400000 AS INTEGER)
         FROM agent_chat_messages
         WHERE thread_id = ?1 AND id > ?2
         ORDER BY id ASC",
    )?;
    let rows = stmt.query_map(params![thread_id, after_id], |row| {
        Ok((
            row.get::<_, i64>(0)?,
            row.get::<_, String>(1)?,
            row.get::<_, i64>(2)?,
        ))
    })?;
    rows.collect()
}

/// Versioned cache for the expensive model-written portion of a conversation
/// handoff. Direct transcript fallback is deterministic and is never cached.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentChatHandoffSummaryCache {
    pub revision_message_id: i64,
    pub summarizer_provider: String,
    pub summarizer_model: String,
    pub summarizer_effort: Option<String>,
    pub prompt_version: u32,
    pub summary: String,
    pub generated_at: String,
}

/// One hit in the durable conversation index. `message_id` points back to
/// the persisted event so the frontend can reopen the thread and jump to the
/// matching turn; title-only hits intentionally leave it empty.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq)]
pub struct AgentChatSearchResult {
    pub message_id: Option<i64>,
    pub thread_id: String,
    pub workspace_id: String,
    pub cwd: Option<String>,
    pub provider: String,
    pub session_title: Option<String>,
    /// `user`, `assistant`, or `title`.
    pub role: String,
    pub turn_id: Option<String>,
    pub snippet: String,
    pub created_at: String,
}

/// The legacy `fast_mode` flag a native service tier maps to. Premium tiers
/// read as Fast; other tiers (for example Flex) must not look like premium
/// Fast to a legacy client that cannot represent them. Persistence and
/// session start share this so a guarded launch compares like with like.
pub(crate) fn legacy_fast_mode(tier: &str) -> bool {
    matches!(tier, "fast" | "priority" | "ultrafast")
}

/// Per-thread chat configuration written alongside an
/// `agent_chat_sessions` row. Every field is a tri-state so callers
/// (session start, the picker-driven update command, auto-resume) can
/// express three distinct intents per column:
///
/// - `None` (outer) — field absent: leave the stored value untouched.
/// - `Some(None)` — explicit clear: set the column to `NULL`.
/// - `Some(Some(v))` — set the column to `v`.
///
/// The tri-state matters for the model-change compat reset: switching
/// to a model that has no effort levels / no 1m context must be able to
/// CLEAR `effort` / `context_window` back to `NULL`, otherwise the stale
/// value is resurrected on the next restart (it would be paired with a
/// model that doesn't support it). A plain `Option<String>` can't
/// express "clear" — a JSON `null` and an absent field both deserialize
/// to `None` — so the fields are `Option<Option<String>>` with a
/// custom deserializer that maps an explicit `null` to `Some(None)`.
/// See [`DatabaseStore::update_agent_chat_session_config`].
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
pub struct AgentChatSessionConfig {
    #[serde(default, deserialize_with = "deserialize_tristate")]
    pub model: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_tristate")]
    pub effort: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_tristate")]
    pub context_window: Option<Option<String>>,
    #[serde(default, deserialize_with = "deserialize_tristate")]
    pub permission_mode: Option<Option<String>>,
    /// Unlike the nullable string fields, fast mode has a concrete standard
    /// state, so a plain optional boolean can express leave/set-false/set-true.
    #[serde(default)]
    pub fast_mode: Option<bool>,
    #[serde(default)]
    pub service_tier: Option<String>,
}

/// Deserialize a present field (whether `null` or a value) into the
/// inner `Some(..)` of an [`AgentChatSessionConfig`] tri-state, so an
/// explicit JSON `null` becomes `Some(None)` (clear) rather than being
/// indistinguishable from an absent field. Absent fields fall through
/// to `#[serde(default)]` = `None` (leave untouched).
fn deserialize_tristate<'de, D>(deserializer: D) -> Result<Option<Option<String>>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    Ok(Some(Option::<String>::deserialize(deserializer)?))
}

impl AgentChatSessionConfig {
    /// Build a config that overwrites a column with a concrete value.
    /// Convenience for callers that always set (never clear) a field.
    pub fn set(value: impl Into<String>) -> Option<Option<String>> {
        Some(Some(value.into()))
    }

    /// Map a plain `Option<String>` (the shape most internal callers
    /// hold) into the tri-state with "leave untouched on `None`"
    /// semantics: `Some(v)` → set to `v`, `None` → leave the column
    /// unchanged. Use for session-start / auto-resume snapshots that
    /// should never clear a column they simply don't know about.
    pub fn keep_or_set(value: Option<String>) -> Option<Option<String>> {
        value.map(Some)
    }
}

/// Persisted bookkeeping for the run-start rollback checkpoint
/// (issue #80): the background working-tree snapshot taken when an
/// agent-chat session starts. The snapshot itself lives in the repo's
/// object database, anchored on `ref_name`; this row records where it
/// is and what state to restore (`head_commit` / `branch`).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AgentChatCheckpointRecord {
    pub thread_id: String,
    pub workspace_id: String,
    pub repo_path: String,
    pub ref_name: String,
    pub snapshot_commit: String,
    pub head_commit: String,
    pub branch: Option<String>,
    pub created_at: String,
}

/// One exact pre-dispatch workspace snapshot in a thread's contiguous
/// provider conversation timeline.
#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
pub struct AgentChatTurnCheckpointRecord {
    pub thread_id: String,
    pub workspace_id: String,
    pub repo_path: String,
    pub turn_index: i64,
    pub client_nonce: Option<String>,
    pub transcript_cutoff_id: i64,
    pub ref_name: String,
    pub snapshot_commit: String,
    pub head_commit: String,
    pub branch: Option<String>,
    pub created_at: String,
}

/// Filesystem state a committed true revert left behind. Git refs and chat
/// image files live outside SQLite, so the command layer reclaims them after
/// the revert transaction commits.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AgentChatTurnRevertOutcome {
    /// `(repo_path, ref_name)` checkpoint refs the revert made obsolete.
    pub removed_refs: Vec<(String, String)>,
    /// Payloads of the trimmed transcript rows that carried attachments.
    pub removed_image_payloads: Vec<String>,
    /// Payloads of the RETAINED rows that carried attachments — a file a
    /// surviving turn still references must not be deleted (a re-sent
    /// attachment can appear on both sides of the cutoff).
    pub retained_image_payloads: Vec<String>,
}

/// Staged Claude history. The old cursor remains usable until the SQLite cut
/// and the replacement cursor commit together.
pub(crate) struct ClaudeTurnRevert<'a> {
    pub original_session_id: &'a str,
    pub session_id: Option<uuid::Uuid>,
    pub prompt_ids: HashMap<uuid::Uuid, uuid::Uuid>,
}

/// Filesystem state whose owning session rows were removed while duplicate
/// provider sessions were collapsed. The command layer uses this after the
/// database transaction commits to remove external image directories and Git
/// refs that SQLite cannot cascade-delete itself.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct AgentChatSessionCleanup {
    /// The row the others were merged into.
    pub survivor: String,
    /// The merged-away rows, now deleted.
    pub thread_ids: Vec<String>,
    /// `(thread_id, repo_path)` pairs that may own a pre-restore safety ref.
    pub repo_paths: Vec<(String, String)>,
    /// Exact `(repo_path, ref_name)` checkpoint refs to delete.
    pub checkpoint_refs: Vec<(String, String)>,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default, PartialEq, Eq)]
pub struct ProjectScripts {
    #[serde(default)]
    pub setup: Vec<String>,
    #[serde(default)]
    pub teardown: Vec<String>,
    #[serde(default)]
    pub run: Option<String>,
    #[serde(default)]
    pub worktree_includes: Vec<String>,
}

/// A paired web-remote browser device. One row in `web_remote_sessions`.
/// `token_hash` is the SHA-256 (hex) of the bearer token handed to the
/// browser at pair time; the plaintext token is never persisted.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WebRemoteSessionRecord {
    pub id: String,
    pub name: Option<String>,
    pub user_agent: Option<String>,
    #[serde(skip_serializing)]
    pub token_hash: String,
    pub created_at: String,
    pub last_seen_at: Option<String>,
    pub approved: bool,
    pub revoked: bool,
    /// How this session was admitted: `"pair"` (pairing-token QR/link) or
    /// `"account"` (proved ownership of the desktop's signed-in Codemux
    /// account via `POST /api/pair-account`). Legacy rows written before this
    /// column existed default to `"pair"`.
    pub source: String,
    /// For `source = "account"` sessions, the Codemux account `user.id` that
    /// was verified to equal the desktop's own signed-in user at admission
    /// time. `None` for pairing-token sessions.
    pub account_user_id: Option<String>,
}

fn database_path() -> Option<PathBuf> {
    #[cfg(test)]
    if let Some(root) = crate::test_isolation::isolated_root() {
        return Some(root.join("config").join(crate::APP_DIR_NAME).join("codemux.db"));
    }

    let config = dirs::config_dir()?;
    Some(config.join(crate::APP_DIR_NAME).join("codemux.db"))
}

/// Directory holding `codemux.db`. The resource monitor checks free space on
/// this volume, since a full disk breaks every SQLite write.
pub(crate) fn database_dir() -> Option<PathBuf> {
    database_path()?.parent().map(Path::to_path_buf)
}

/// Keep the persisted conversations, auth token and other account data out of
/// reach of other local users. SQLite creates the database and its WAL files
/// with the process umask, which is commonly 022. Tighten the directory first
/// so newly created files are private even before their own modes are fixed.
fn ensure_private_database_storage(db_path: &std::path::Path) -> Result<(), String> {
    let parent = db_path
        .parent()
        .ok_or_else(|| "Database path has no parent directory".to_string())?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::DirBuilderExt;
        std::fs::DirBuilder::new()
            .recursive(true)
            .mode(0o700)
            .create(parent)
            .map_err(|e| format!("Failed to create config directory: {e}"))?;
    }
    #[cfg(not(unix))]
    std::fs::create_dir_all(parent)
        .map_err(|e| format!("Failed to create config directory: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};

        let dir = std::fs::symlink_metadata(parent)
            .map_err(|e| format!("Failed to inspect config directory: {e}"))?;
        let uid = unsafe { libc::getuid() };
        if !dir.file_type().is_dir() || dir.uid() != uid {
            return Err("Config directory is not owned by this user in a real directory".into());
        }
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed to make config directory private: {e}"))?;
        for suffix in ["", "-wal", "-shm"] {
            let mut name = db_path.as_os_str().to_os_string();
            name.push(suffix);
            let path = std::path::PathBuf::from(name);
            match std::fs::symlink_metadata(&path) {
                Ok(meta) if meta.file_type().is_file() && meta.uid() == uid => {
                    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600))
                        .map_err(|e| format!("Failed to make database file private: {e}"))?;
                }
                Ok(_) => return Err(format!("Database path is not an owned regular file: {}", path.display())),
                Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
                Err(e) => return Err(format!("Failed to inspect database file: {e}")),
            }
        }
    }
    Ok(())
}

fn create_schema(conn: &Connection) -> Result<(), String> {
    conn.execute_batch(lifecycle_worktrees::SCHEMA).map_err(|error| error.to_string())?;
    conn.execute_batch(agent_control::SCHEMA).map_err(|e| e.to_string())?;
    mcp_connector::migrate(conn)?;
    conn.execute_batch(local_sessions::SCHEMA).map_err(|e|e.to_string())?;
    hermes::migrate(conn).map_err(|e| e.to_string())?;
    custom_acp::migrate(conn).map_err(|e| e.to_string())?;
    mcp_project_approvals::migrate(conn).map_err(|e| e.to_string())?;
    conn.execute_batch(
        "
        CREATE TABLE IF NOT EXISTS schema_version (
            version INTEGER NOT NULL
        );

        CREATE TABLE IF NOT EXISTS settings (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL DEFAULT 'local',
            key TEXT NOT NULL,
            value TEXT NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE(user_id, key)
        );

        CREATE TABLE IF NOT EXISTS projects (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL DEFAULT 'local',
            name TEXT NOT NULL,
            path TEXT NOT NULL,
            color TEXT,
            tab_order INTEGER NOT NULL DEFAULT 0,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE(user_id, path)
        );

        CREATE TABLE IF NOT EXISTS workspace_state (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL DEFAULT 'local',
            workspace_id TEXT NOT NULL,
            project_id INTEGER REFERENCES projects(id),
            tab_order INTEGER NOT NULL DEFAULT 0,
            is_collapsed INTEGER NOT NULL DEFAULT 0,
            last_active_at TEXT,
            UNIQUE(user_id, workspace_id)
        );

        CREATE TABLE IF NOT EXISTS ui_state (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL DEFAULT 'local',
            key TEXT NOT NULL,
            value TEXT NOT NULL,
            UNIQUE(user_id, key)
        );

        CREATE TABLE IF NOT EXISTS recent_projects (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL DEFAULT 'local',
            path TEXT NOT NULL,
            name TEXT NOT NULL,
            last_opened_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE(user_id, path)
        );

        CREATE TABLE IF NOT EXISTS auth_tokens (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            encrypted_data BLOB NOT NULL,
            updated_at TEXT NOT NULL DEFAULT (datetime('now'))
        );

        CREATE TABLE IF NOT EXISTS legacy_auth_token_import (
            id INTEGER PRIMARY KEY CHECK (id = 1)
        );

        CREATE TABLE IF NOT EXISTS auth_session_revision (
            id INTEGER PRIMARY KEY CHECK (id = 1),
            revision INTEGER NOT NULL CHECK (typeof(revision) = 'integer' AND revision >= 0)
        );

        INSERT OR IGNORE INTO auth_session_revision (id, revision) VALUES (1, 0);

        CREATE TABLE IF NOT EXISTS agent_chat_sessions (
            thread_id TEXT PRIMARY KEY,
            sdk_session_id TEXT,
            codex_tool_catalog_key TEXT,
            workspace_id TEXT NOT NULL,
            cwd TEXT,
            provider TEXT NOT NULL,
            title TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            last_active_at TEXT NOT NULL DEFAULT (datetime('now')),
            -- Per-thread chat configuration so a pane reopened after an
            -- app restart re-seeds the user's chosen model / effort /
            -- context-window / permission-mode instead of the provider
            -- default, and so backend auto-resume restarts the SDK
            -- session with the same settings. Nullable for legacy rows.
            model TEXT,
            effort TEXT,
            context_window TEXT,
            permission_mode TEXT,
            fast_mode INTEGER,
            service_tier TEXT
        );

        CREATE INDEX IF NOT EXISTS idx_agent_chat_sessions_workspace
            ON agent_chat_sessions(workspace_id, last_active_at DESC);
        CREATE INDEX IF NOT EXISTS idx_agent_chat_sessions_cwd
            ON agent_chat_sessions(cwd, last_active_at DESC);

        CREATE TABLE IF NOT EXISTS agent_chat_messages (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            thread_id TEXT NOT NULL,
            payload TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            FOREIGN KEY (thread_id)
                REFERENCES agent_chat_sessions(thread_id)
                ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_agent_chat_messages_thread
            ON agent_chat_messages(thread_id, id ASC);

        -- Replies whose linked local images are still being copied into the
        -- conversation (see commands::reply_images). Written with the reply's
        -- row, removed once its copies are recorded, so a copy cut short by a
        -- quit resumes on the next launch. Cascade keeps a job from outliving
        -- its row.
        CREATE TABLE IF NOT EXISTS agent_chat_reply_image_jobs (
            row_id INTEGER PRIMARY KEY
                REFERENCES agent_chat_messages(id) ON DELETE CASCADE
        );

        -- Numeric affinity matches the row-id comparison, including legacy
        -- numeric JSON strings. Accept JSON5 TEXT like json_extract while
        -- excluding malformed input from this derived index.
        CREATE INDEX IF NOT EXISTS idx_agent_chat_messages_user_control
            ON agent_chat_messages(thread_id, CAST(json_extract(payload, '$.user_message_id') AS NUMERIC))
            WHERE json_valid(payload, 2) AND json_extract(payload, '$.type') = 'native_user_control';

        -- Lazy, model-written conversation handoffs (schema v16). One cache
        -- row per source conversation is sufficient: changing utility model,
        -- prompt version, or source revision replaces it atomically. The
        -- source transcript remains authoritative and cascade deletion keeps
        -- this derived data from outliving it.
        CREATE TABLE IF NOT EXISTS agent_chat_handoff_summaries (
            thread_id TEXT PRIMARY KEY,
            revision_message_id INTEGER NOT NULL,
            summarizer_provider TEXT NOT NULL,
            summarizer_model TEXT NOT NULL,
            summarizer_effort TEXT,
            prompt_version INTEGER NOT NULL,
            summary TEXT NOT NULL,
            generated_at TEXT NOT NULL DEFAULT (datetime('now')),
            FOREIGN KEY (thread_id)
                REFERENCES agent_chat_sessions(thread_id)
                ON DELETE CASCADE
        );

        -- Full-text conversation index (schema v14). Its rowid is the
        -- durable source message id. Keep only human-visible conversation
        -- prose: user messages and top-level assistant text. Tool payloads,
        -- reasoning, workflow state, and subagent internals stay out.
        CREATE VIRTUAL TABLE IF NOT EXISTS agent_chat_search USING fts5(
            content,
            thread_id UNINDEXED,
            role UNINDEXED,
            turn_id UNINDEXED,
            tokenize = 'unicode61 remove_diacritics 2'
        );

        -- Reinstall derived-index triggers so existing databases get new event types.
        DROP TRIGGER IF EXISTS agent_chat_search_after_insert;
        DROP TRIGGER IF EXISTS agent_chat_search_after_update;
        CREATE TRIGGER IF NOT EXISTS agent_chat_search_after_insert
        AFTER INSERT ON agent_chat_messages
        BEGIN
            INSERT INTO agent_chat_search(rowid, content, thread_id, role, turn_id)
            SELECT
                NEW.id,
                CASE
                    WHEN json_extract(NEW.payload, '$.type') = 'user_message'
                        THEN json_extract(NEW.payload, '$.text')
                    WHEN json_extract(NEW.payload, '$.type') = 'questions_asked'
                        THEN COALESCE(json_extract(NEW.payload, '$.question.text'), '') || char(10) ||
                            (SELECT group_concat(json_extract(value, '$.title'), char(10)) FROM json_each(NEW.payload, '$.question.questions'))
                    WHEN json_extract(NEW.payload, '$.type') = 'question_resolved'
                        THEN (SELECT group_concat(value, char(10)) FROM json_each(NEW.payload, '$.resolution.answers'))
                    ELSE json_extract(NEW.payload, '$.item.text')
                END,
                NEW.thread_id,
                CASE
                    WHEN json_extract(NEW.payload, '$.type') IN ('user_message', 'question_resolved')
                        THEN 'user'
                    ELSE 'assistant'
                END,
                CASE
                    WHEN json_extract(NEW.payload, '$.type') = 'item_completed'
                        THEN json_extract(NEW.payload, '$.turn_id')
                    WHEN json_extract(NEW.payload, '$.type') = 'questions_asked'
                        THEN json_extract(NEW.payload, '$.question.source_turn_id')
                    WHEN json_extract(NEW.payload, '$.type') = 'question_resolved'
                        THEN json_extract(NEW.payload, '$.resolution.delivery.turn_id')
                    ELSE NULL
                END
            WHERE json_valid(NEW.payload)
              AND (
                    (json_extract(NEW.payload, '$.type') = 'questions_asked' AND json_extract(NEW.payload, '$.question.subagent_id') IS NULL)
                    OR (json_extract(NEW.payload, '$.type') = 'question_resolved' AND json_extract(NEW.payload, '$.resolution.status') = 'answered')
                    OR (
                        json_extract(NEW.payload, '$.type') = 'user_message'
                        AND length(trim(COALESCE(json_extract(NEW.payload, '$.text'), ''))) > 0
                    )
                    OR
                    (
                        json_extract(NEW.payload, '$.type') = 'item_completed'
                        AND json_extract(NEW.payload, '$.item.kind') = 'assistant_text'
                        AND json_extract(NEW.payload, '$.subagent_id') IS NULL
                        AND length(trim(COALESCE(json_extract(NEW.payload, '$.item.text'), ''))) > 0
                    )
              );
        END;

        CREATE TRIGGER IF NOT EXISTS agent_chat_search_after_delete
        AFTER DELETE ON agent_chat_messages
        BEGIN
            DELETE FROM agent_chat_search WHERE rowid = OLD.id;
        END;

        -- Thread ids change when a provider promotes or de-duplicates a
        -- persisted session, so updates have to move their FTS rows too.
        CREATE TRIGGER IF NOT EXISTS agent_chat_search_after_update
        AFTER UPDATE OF thread_id, payload ON agent_chat_messages
        BEGIN
            DELETE FROM agent_chat_search WHERE rowid = OLD.id;
            INSERT INTO agent_chat_search(rowid, content, thread_id, role, turn_id)
            SELECT
                NEW.id,
                CASE
                    WHEN json_extract(NEW.payload, '$.type') = 'user_message'
                        THEN json_extract(NEW.payload, '$.text')
                    WHEN json_extract(NEW.payload, '$.type') = 'questions_asked'
                        THEN COALESCE(json_extract(NEW.payload, '$.question.text'), '') || char(10) ||
                            (SELECT group_concat(json_extract(value, '$.title'), char(10)) FROM json_each(NEW.payload, '$.question.questions'))
                    WHEN json_extract(NEW.payload, '$.type') = 'question_resolved'
                        THEN (SELECT group_concat(value, char(10)) FROM json_each(NEW.payload, '$.resolution.answers'))
                    ELSE json_extract(NEW.payload, '$.item.text')
                END,
                NEW.thread_id,
                CASE
                    WHEN json_extract(NEW.payload, '$.type') IN ('user_message', 'question_resolved')
                        THEN 'user'
                    ELSE 'assistant'
                END,
                CASE
                    WHEN json_extract(NEW.payload, '$.type') = 'item_completed'
                        THEN json_extract(NEW.payload, '$.turn_id')
                    WHEN json_extract(NEW.payload, '$.type') = 'questions_asked'
                        THEN json_extract(NEW.payload, '$.question.source_turn_id')
                    WHEN json_extract(NEW.payload, '$.type') = 'question_resolved'
                        THEN json_extract(NEW.payload, '$.resolution.delivery.turn_id')
                    ELSE NULL
                END
            WHERE json_valid(NEW.payload)
              AND (
                    (json_extract(NEW.payload, '$.type') = 'questions_asked' AND json_extract(NEW.payload, '$.question.subagent_id') IS NULL)
                    OR (json_extract(NEW.payload, '$.type') = 'question_resolved' AND json_extract(NEW.payload, '$.resolution.status') = 'answered')
                    OR (
                        json_extract(NEW.payload, '$.type') = 'user_message'
                        AND length(trim(COALESCE(json_extract(NEW.payload, '$.text'), ''))) > 0
                    )
                    OR
                    (
                        json_extract(NEW.payload, '$.type') = 'item_completed'
                        AND json_extract(NEW.payload, '$.item.kind') = 'assistant_text'
                        AND json_extract(NEW.payload, '$.subagent_id') IS NULL
                        AND length(trim(COALESCE(json_extract(NEW.payload, '$.item.text'), ''))) > 0
                    )
              );
        END;

        -- Usage ledger behind Settings → Usage. Most rows are a
        -- materialized local cache of provider-owned history (Claude/Codex
        -- transcripts and OpenCode storage). Grok is the exception: its ACP
        -- PromptResponse is the durable provider-owned bill, so exact
        -- per-turn rows are recorded live with a stable import key.
        --
        -- Deliberately carries NO foreign key to `agent_chat_sessions`.
        -- Every other chat-adjacent table cascades on session delete,
        -- which is right for transcript state and wrong for accounting:
        -- deleting a chat from the history dropdown must not silently
        -- rewrite last month's spend. `thread_id` and `workspace_id` are
        -- therefore denormalized copies, valid after their sources are
        -- gone.
        --
        -- The four token columns are non-overlapping, so a token total is
        -- their plain sum. `cost_usd` is the provider-reported or static
        -- API-equivalent estimate frozen when the cache row is derived.
        CREATE TABLE IF NOT EXISTS agent_usage_ledger (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            created_at INTEGER NOT NULL,     -- unix ms
            thread_id TEXT NOT NULL,
            workspace_id TEXT,
            provider TEXT NOT NULL,
            model TEXT,
            subagent INTEGER NOT NULL DEFAULT 0,
            input_tokens INTEGER NOT NULL DEFAULT 0,
            output_tokens INTEGER NOT NULL DEFAULT 0,
            cache_read_tokens INTEGER NOT NULL DEFAULT 0,
            cache_write_tokens INTEGER NOT NULL DEFAULT 0,
            -- Informational SUBSET of output_tokens, never added into a
            -- total. Present so the dashboard can report how much of the
            -- output was reasoning; 0 when the provider reports no split.
            reasoning_tokens INTEGER NOT NULL DEFAULT 0,
            cost_usd REAL,
            -- provider (upstream catalogue rates) | table (our static
            -- price list) | NULL (unpriced). Lets the UI show how much of
            -- a total is measured rather than estimated.
            cost_source TEXT,
            -- `provider_history`: derived from durable local history and safe
            -- to rebuild; `live`: an exact provider bill with no separate
            -- history importer (currently Grok).
            source TEXT NOT NULL DEFAULT 'provider_history',
            -- Provider-native idempotency key. Every history row has one.
            import_key TEXT
        );


        -- Signatures of provider history sources, so unchanged files and
        -- databases can be skipped. Keyed by absolute path.
        CREATE TABLE IF NOT EXISTS usage_import_state (
            path TEXT PRIMARY KEY,
            mtime_ms INTEGER NOT NULL,
            size_bytes INTEGER NOT NULL,
            consumed_bytes INTEGER NOT NULL,
            scanned_at INTEGER NOT NULL
        );

        -- Every dashboard query is a time-range scan.
        CREATE INDEX IF NOT EXISTS idx_agent_usage_ledger_created
            ON agent_usage_ledger(created_at);

        -- Run-start rollback checkpoints (issue #80). One row per
        -- thread: the background snapshot taken when the agent-chat
        -- session started. `ref_name` is the shadow git ref anchoring
        -- the snapshot (refs/codemux/checkpoints/<id>); pruning that
        -- ref deletes this row too. Cascade with the session so
        -- deleting a chat from the history dropdown cleans up its
        -- checkpoint bookkeeping.
        CREATE TABLE IF NOT EXISTS agent_chat_checkpoints (
            thread_id TEXT PRIMARY KEY,
            workspace_id TEXT NOT NULL,
            repo_path TEXT NOT NULL,
            ref_name TEXT NOT NULL,
            snapshot_commit TEXT NOT NULL,
            head_commit TEXT NOT NULL,
            branch TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            FOREIGN KEY (thread_id)
                REFERENCES agent_chat_sessions(thread_id)
                ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_agent_chat_checkpoints_ref
            ON agent_chat_checkpoints(ref_name);

        -- Turn-addressable checkpoints. These are deliberately separate from
        -- the legacy run-start row: a target is valid only while this ordered
        -- timeline remains contiguous with the provider's native history.
        CREATE TABLE IF NOT EXISTS agent_chat_turn_checkpoints (
            thread_id TEXT NOT NULL,
            turn_index INTEGER NOT NULL,
            workspace_id TEXT NOT NULL,
            repo_path TEXT NOT NULL,
            client_nonce TEXT,
            transcript_cutoff_id INTEGER NOT NULL,
            ref_name TEXT NOT NULL,
            snapshot_commit TEXT NOT NULL,
            head_commit TEXT NOT NULL,
            branch TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            PRIMARY KEY (thread_id, turn_index),
            FOREIGN KEY (thread_id)
                REFERENCES agent_chat_sessions(thread_id)
                ON DELETE CASCADE
        );

        CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_chat_turn_checkpoints_ref
            ON agent_chat_turn_checkpoints(repo_path, ref_name);
        CREATE INDEX IF NOT EXISTS idx_agent_chat_turn_checkpoints_nonce
            ON agent_chat_turn_checkpoints(thread_id, client_nonce);

        -- Pending automatic resumes after a provider usage limit (schema
        -- v18). One row per thread. `resume_at_ms` (unix ms) is when the
        -- backend scheduler re-sends the interrupted request; NULL means
        -- 'not armed right now' while `attempts` still remembers how many
        -- automatic resumes fired since the user's last own message. Kept
        -- in SQLite so a multi-hour wait survives an app restart.
        CREATE TABLE IF NOT EXISTS agent_chat_usage_resumes (
            thread_id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            resume_at_ms INTEGER,
            attempts INTEGER NOT NULL DEFAULT 0,
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            FOREIGN KEY (thread_id)
                REFERENCES agent_chat_sessions(thread_id)
                ON DELETE CASCADE
        );

        CREATE INDEX IF NOT EXISTS idx_agent_chat_usage_resumes_due
            ON agent_chat_usage_resumes(resume_at_ms);

        -- Hosts (Step 2 of cloud push — Settings → Hosts pane data model).
        --
        -- Each row is a user-defined SSH target plus a friendly name. The
        -- workspace will eventually carry a `host_id` pointing at one of
        -- these (or NULL meaning local). SSH credentials are NOT stored
        -- here and never leave the device — they live in ~/.ssh/. This
        -- table holds only the *identity* of the remote box.
        --
        -- `server_id` is the row id assigned by the API when this host
        -- syncs to the cloud, used to correlate local <-> server rows on
        -- merge. NULL until the first successful push.
        --
        -- `deleted_at` is a soft-delete tombstone so deletions sync
        -- cleanly: we keep the row locally with a deletion timestamp,
        -- push the delete, then the next pull will see it gone from
        -- the server and we can hard-delete locally. Matches the
        -- pattern Vexis uses for voice data lifecycle.
        --
        -- `dirty` flag mirrors the settings-sync model: 1 means the
        -- local row has unpushed changes, 0 means it matches the
        -- last-known server state. Lets `hosts_sync` push only what
        -- changed.
        CREATE TABLE IF NOT EXISTS hosts (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL DEFAULT 'local',
            server_id TEXT,
            name TEXT NOT NULL,
            ssh_target TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            deleted_at TEXT,
            dirty INTEGER NOT NULL DEFAULT 1,
            -- Local-only observation columns written by the inventory
            -- poller (`hosts_status`): when THIS install last reached the
            -- host over SSH and the last workspace-disk measurement with
            -- its timestamp. They are never pushed, and a server pull
            -- (`upsert_host_from_server`) must never overwrite them —
            -- another device's view of 'last seen' is meaningless here.
            last_seen_at TEXT,
            disk_bytes INTEGER,
            disk_measured_at TEXT,
            UNIQUE(user_id, server_id)
        );

        CREATE INDEX IF NOT EXISTS idx_hosts_user
            ON hosts(user_id, deleted_at);
        CREATE INDEX IF NOT EXISTS idx_hosts_dirty
            ON hosts(user_id, dirty)
            WHERE dirty = 1;

        -- Automations — scheduled agent runs on a chosen host.
        --
        -- An automation is a named prompt + agent + recurrence. The
        -- recurrence lives in `schedule` as a complete iCalendar block
        -- (a DTSTART line plus one RRULE line, RFC 5545); `timezone`
        -- holds the IANA zone for display. The host-side scheduler
        -- (codemux-remote) reads `next_run_at` to decide when to fire.
        --
        -- `host_id` is a plain integer, NOT a foreign key: hosts are
        -- soft-deleted then physically purged by the sync layer, and a
        -- hard FK would block that purge. A dangling `host_id` is
        -- surfaced to the user as a removed-host state rather than
        -- corrupting the row.
        --
        -- `server_id` / `deleted_at` / `dirty` mirror the `hosts` table
        -- so the account-sync layer (a future `automations_sync`) can
        -- be added with no schema migration.
        CREATE TABLE IF NOT EXISTS automations (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL DEFAULT 'local',
            server_id TEXT,
            name TEXT NOT NULL,
            prompt TEXT NOT NULL,
            agent TEXT NOT NULL DEFAULT 'claude',
            schedule TEXT NOT NULL,
            timezone TEXT NOT NULL DEFAULT 'UTC',
            host_id INTEGER,
            project_path TEXT,
            project_remote TEXT,
            enabled INTEGER NOT NULL DEFAULT 1,
            retention_limit INTEGER NOT NULL DEFAULT 10,
            last_run_at TEXT,
            next_run_at TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            deleted_at TEXT,
            dirty INTEGER NOT NULL DEFAULT 1,
            UNIQUE(user_id, server_id)
        );

        CREATE INDEX IF NOT EXISTS idx_automations_user
            ON automations(user_id, deleted_at);
        CREATE INDEX IF NOT EXISTS idx_automations_dirty
            ON automations(user_id, dirty)
            WHERE dirty = 1;

        -- Automation runs — one row per fire (or skipped fire).
        --
        -- `UNIQUE(automation_id, scheduled_for)` is the idempotency key:
        -- `scheduled_for` is floored to the minute by the caller, so a
        -- re-delivered tick for the same minute is a no-op insert. Run
        -- rows are kept indefinitely (history is cheap, text-only); only
        -- the agent worktrees on the host are pruned, per the
        -- automation's `retention_limit`.
        CREATE TABLE IF NOT EXISTS automation_runs (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            automation_id INTEGER NOT NULL
                REFERENCES automations(id) ON DELETE CASCADE,
            status TEXT NOT NULL DEFAULT 'scheduled',
            scheduled_for TEXT NOT NULL,
            started_at TEXT,
            finished_at TEXT,
            host_id INTEGER,
            workspace_id TEXT,
            branch TEXT,
            pr_url TEXT,
            error TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            UNIQUE(automation_id, scheduled_for)
        );

        CREATE INDEX IF NOT EXISTS idx_automation_runs_automation
            ON automation_runs(automation_id, scheduled_for DESC);

        -- Workspaces sync mirror (cross-device workspace registry).
        --
        -- Holds the metadata that lets *other devices* of the same
        -- account discover that a workspace exists and (later) pull
        -- it back. Runtime state — pane tree, terminal sessions, git
        -- stats, notification count — lives in the app_state JSON
        -- blob and is per-device. This table is JUST the synced
        -- identity + host + project metadata.
        --
        -- `workspace_id` is THIS device local id (e.g. workspace-42
        -- from next_id), or NULL when the row was pulled from
        -- another device and hasn't been adopted here yet. The
        -- originating device local id is never re-used cross-device
        -- — every device assigns its own when adopting.
        --
        -- `server_id` is the cross-device identity (the
        -- `codemux_workspaces.id` BIGSERIAL stringified). NULL until
        -- this row's first successful push.
        --
        -- `host_server_id` is the cross-device host identity
        -- (`codemux_hosts.id` stringified). NULL means the workspace
        -- lives on the device that created the row. Maps back to a
        -- local `hosts.id` via the `hosts.server_id` column.
        --
        -- Same soft-delete + dirty model as the `hosts` and
        -- `automations` tables. `workspaces_sync` is intentionally a
        -- separate table from `workspace_state` because the latter
        -- is per-device runtime UI state (tab order, collapse), not
        -- cross-device identity.
        CREATE TABLE IF NOT EXISTS workspaces_sync (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id TEXT NOT NULL DEFAULT 'local',
            server_id TEXT,
            workspace_id TEXT,
            title TEXT NOT NULL,
            host_server_id TEXT,
            project_path TEXT,
            project_remote TEXT,
            git_branch TEXT,
            default_branch TEXT,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            updated_at TEXT NOT NULL DEFAULT (datetime('now')),
            deleted_at TEXT,
            dirty INTEGER NOT NULL DEFAULT 1,
            UNIQUE(user_id, server_id),
            UNIQUE(user_id, workspace_id)
        );

        CREATE INDEX IF NOT EXISTS idx_workspaces_sync_user
            ON workspaces_sync(user_id, deleted_at);
        CREATE INDEX IF NOT EXISTS idx_workspaces_sync_dirty
            ON workspaces_sync(user_id, dirty)
            WHERE dirty = 1;
        CREATE INDEX IF NOT EXISTS idx_workspaces_sync_host
            ON workspaces_sync(user_id, host_server_id);

        -- Web remote access: one row per paired browser device (schema v8).
        -- The session token is never stored in the clear — `token_hash` holds
        -- its SHA-256 and the auth layer does a constant-time compare. A
        -- device stays in this table (revoked = 1) after revocation so the
        -- desktop UI can still show a history entry; the auth layer treats any
        -- revoked = 1 row as dead. `approved` gates ws-ticket issuance when the
        -- server runs in require-approval mode. See web_remote::auth.
        CREATE TABLE IF NOT EXISTS web_remote_sessions (
            id TEXT PRIMARY KEY,
            name TEXT,
            user_agent TEXT,
            token_hash TEXT NOT NULL,
            created_at TEXT NOT NULL DEFAULT (datetime('now')),
            last_seen_at TEXT,
            approved INTEGER NOT NULL DEFAULT 0,
            revoked INTEGER NOT NULL DEFAULT 0
        );
        ",
    )
    .map_err(|e| format!("Failed to create database schema: {e}"))?;

    // Additive column migrations. `CREATE TABLE IF NOT EXISTS` above is a
    // no-op on a database that already has the table, so a column added
    // to an existing table needs an explicit `ALTER TABLE`. Each is
    // idempotent: on a fresh database the column is already present and
    // SQLite returns a "duplicate column name" error, which we swallow.
    for stmt in [
        // The retired orchestration feature owned this table. Removing it here
        // reclaims existing installs' stale run history; fresh databases never
        // create it.
        "DROP TABLE IF EXISTS openflow_history",
        "ALTER TABLE automations ADD COLUMN project_remote TEXT",
        // Devices page: local-only host observations (see the `hosts`
        // CREATE above for why a server pull must never touch these).
        "ALTER TABLE hosts ADD COLUMN last_seen_at TEXT",
        "ALTER TABLE hosts ADD COLUMN disk_bytes INTEGER",
        "ALTER TABLE hosts ADD COLUMN disk_measured_at TEXT",
        "ALTER TABLE automation_runs ADD COLUMN branch TEXT",
        "ALTER TABLE automation_runs ADD COLUMN pr_url TEXT",
        // Phase-4 divergence detection: workspace git HEAD sha so
        // the overview can flag when the same project+branch
        // exists on multiple devices with different HEADs.
        "ALTER TABLE workspaces_sync ADD COLUMN git_head_sha TEXT",
        // Auto-publish: stable UUID assigned by the remote daemon
        // (`remote::workspace::Workspace.id`) when the desktop
        // discovers a workspace by polling a host. Lets the
        // host-inventory reconcile pass dedupe across repeated polls
        // — i.e. "did I already insert a sync row for this host's
        // workspace UUID?" Always null for rows that originated on
        // this device or arrived purely via cloud pull.
        "ALTER TABLE workspaces_sync ADD COLUMN origin_uid TEXT",
        // First-class project identity (see `project_identity.rs`).
        // Deterministic `UUIDv5(canonical remote ?? project_root)` so a
        // project's main checkout + worktrees group together and the
        // same repo converges across hosts/devices. `workspace_kind` is
        // 'main' | 'worktree'. Set locally by the host-inventory poller
        // and `set_workspace_project_root`, and — unlike `origin_uid` —
        // server-authoritative on pull: the cloud `codemux_workspaces`
        // schema now carries both, so `upsert_workspace_sync_from_server`
        // persists them from the server row.
        "ALTER TABLE workspaces_sync ADD COLUMN project_uid TEXT",
        "ALTER TABLE workspaces_sync ADD COLUMN workspace_kind TEXT",
        "ALTER TABLE workspaces_sync ADD COLUMN origin_path TEXT",
        // The repo's default branch as reported by the daemon poller
        // (`origin/HEAD` → main/master → current). Local-only column: it is
        // NOT sent to the cloud API (`ServerWorkspace`/`WorkspaceUpsertBody`
        // omit it), so it survives cloud pulls untouched and needs no
        // server-schema change. Lets a pull land a repo ROOT on the right
        // branch and protect it even when `git_branch` is null.
        "ALTER TABLE workspaces_sync ADD COLUMN default_branch TEXT",
        // Per-thread chat configuration (restart-resume follow-up).
        // Existing databases predate these columns; add them so a pane
        // reopened after a restart re-seeds the user's model / effort /
        // context-window / permission-mode and the auto-resume path can
        // rebuild the SDK session with the same settings.
        "ALTER TABLE agent_chat_sessions ADD COLUMN model TEXT",
        "ALTER TABLE agent_chat_sessions ADD COLUMN effort TEXT",
        "ALTER TABLE agent_chat_sessions ADD COLUMN context_window TEXT",
        "ALTER TABLE agent_chat_sessions ADD COLUMN permission_mode TEXT",
        "ALTER TABLE agent_chat_sessions ADD COLUMN fast_mode INTEGER",
        "ALTER TABLE agent_chat_sessions ADD COLUMN service_tier TEXT",
        "ALTER TABLE agent_chat_sessions ADD COLUMN codex_tool_catalog_key TEXT",
        "ALTER TABLE agent_chat_local_imports ADD COLUMN native_id TEXT",
        // Web-remote account mode (Stage A): how a session was admitted and,
        // for account-minted sessions, the verified Codemux account user id.
        // `source` defaults to 'pair' so every pre-existing (pairing-token) row
        // reads back as a paired device; account sessions set it to 'account'.
        "ALTER TABLE web_remote_sessions ADD COLUMN source TEXT NOT NULL DEFAULT 'pair'",
        "ALTER TABLE web_remote_sessions ADD COLUMN account_user_id TEXT",
        "ALTER TABLE web_remote_sessions ADD COLUMN relay_browser_hash TEXT",
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_web_remote_relay_browser \
             ON web_remote_sessions(account_user_id, relay_browser_hash)",
        // Backfill permission_mode for rows created before the column above
        // existed. Those rows read back NULL, which makes backend
        // auto-resume rebuild the live session with no permissionMode (SDK
        // `default` mode → an approval prompt for every tool) even though
        // the frontend has always displayed the provider default ("Full
        // access") for them. Heal them to that same displayed default so the
        // UI and the rebuilt session agree. `provider` is stored lowercase
        // (see `upsert_agent_chat_session`); these strings mirror the
        // per-provider fallback in `commands::agent_chat::fallback_permission_mode`
        // and each provider's `default_permission_mode` in
        // `agent_provider/*/capabilities.rs`. OpenCode has no permission
        // modes, so its rows stay NULL. Ordered after the ALTER above so the
        // column exists; idempotent because after the first run no NULL rows
        // remain to update.
        "UPDATE agent_chat_sessions SET permission_mode = 'bypassPermissions' \
             WHERE permission_mode IS NULL AND provider = 'claude'",
        "UPDATE agent_chat_sessions SET permission_mode = 'danger-full-access' \
             WHERE permission_mode IS NULL AND provider = 'codex'",
        // v0.14.2's frontend null-mode fix used Claude's
        // `bypassPermissions` constant for every provider. A Codex launch
        // carrying that unsupported value omitted approvalPolicy/sandbox and
        // fell back to prompting while the picker displayed Full access.
        // Canonicalize already-persisted affected rows on upgrade. The reverse
        // mapping protects the symmetric stale-provider case as well.
        "UPDATE agent_chat_sessions SET permission_mode = 'danger-full-access' \
             WHERE permission_mode = 'bypassPermissions' AND provider = 'codex'",
        "UPDATE agent_chat_sessions SET permission_mode = 'bypassPermissions' \
             WHERE permission_mode = 'danger-full-access' AND provider = 'claude'",
        // Usage-ledger v12: reasoning split + cost provenance.
        "ALTER TABLE agent_usage_ledger ADD COLUMN reasoning_tokens INTEGER NOT NULL DEFAULT 0",
        "ALTER TABLE agent_usage_ledger ADD COLUMN cost_source TEXT",
        // Backfill provenance for rows written before the column existed.
        // Conservatively labels everything 'table' — including OpenCode
        // rows that were actually catalogue-priced, which cannot be
        // distinguished after the fact. It slightly understates the
        // "provider reported" share for pre-upgrade history and corrects
        // itself as new rows land.
        "UPDATE agent_usage_ledger SET cost_source = 'table' \
             WHERE cost_usd IS NOT NULL AND cost_source IS NULL",
        // Usage-ledger v13: CLI-log import provenance.
        "ALTER TABLE agent_usage_ledger ADD COLUMN source TEXT NOT NULL DEFAULT 'provider_history'",
        "ALTER TABLE agent_usage_ledger ADD COLUMN import_key TEXT",
        // Created HERE rather than in the CREATE batch above: on an
        // upgraded database `import_key` does not exist until the ALTER
        // immediately above runs, and a failed statement inside
        // `execute_batch` would abort every remaining CREATE with it.
        // Partial so the many live rows (import_key NULL) are not forced
        // to be distinct from one another.
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_agent_usage_ledger_import_key \
             ON agent_usage_ledger(import_key) WHERE import_key IS NOT NULL",
    ] {
        if let Err(e) = conn.execute(stmt, []) {
            let msg = e.to_string();
            if !msg.contains("duplicate column name") {
                return Err(format!("Schema migration failed ({stmt}): {msg}"));
            }
        }
    }

    let installed_schema_version = conn
        .query_row("SELECT MAX(version) FROM schema_version", [], |row| {
            row.get::<_, Option<u32>>(0)
        })
        .map_err(|e| format!("Failed to read installed schema version: {e}"))?
        .unwrap_or(0);

    // Upgrading users already have transcript rows when the v14 table first
    // appears. Backfill once during that migration; triggers maintain every
    // later insert/update/delete without a full transcript scan at startup.
    if installed_schema_version < 14 {
        conn.execute(
            "INSERT INTO agent_chat_search(rowid, content, thread_id, role, turn_id)
         SELECT
             m.id,
             CASE
                 WHEN json_extract(m.payload, '$.type') = 'user_message'
                     THEN json_extract(m.payload, '$.text')
                 ELSE json_extract(m.payload, '$.item.text')
             END,
             m.thread_id,
             CASE
                 WHEN json_extract(m.payload, '$.type') = 'user_message'
                     THEN 'user'
                 ELSE 'assistant'
             END,
             CASE
                 WHEN json_extract(m.payload, '$.type') = 'item_completed'
                     THEN json_extract(m.payload, '$.turn_id')
                 ELSE NULL
             END
         FROM agent_chat_messages m
         WHERE NOT EXISTS (
                   SELECT 1 FROM agent_chat_search f WHERE f.rowid = m.id
               )
           AND json_valid(m.payload)
           AND (
                 (
                     json_extract(m.payload, '$.type') = 'user_message'
                     AND length(trim(COALESCE(json_extract(m.payload, '$.text'), ''))) > 0
                 )
                 OR
                 (
                     json_extract(m.payload, '$.type') = 'item_completed'
                     AND json_extract(m.payload, '$.item.kind') = 'assistant_text'
                     AND json_extract(m.payload, '$.subagent_id') IS NULL
                     AND length(trim(COALESCE(json_extract(m.payload, '$.item.text'), ''))) > 0
                 )
           )",
            [],
        )
        .map_err(|e| format!("Failed to backfill agent chat search index: {e}"))?;
    }

    async_questions::create_schema(conn)?;
    delegated_tasks::create_schema(conn)?;
    delegation_tasks::create_schema(conn)?;
    follow_ups::create_schema(conn)?;
    pr_watch::create_schema(conn)?;
    automation_triggers::create_schema(conn)?;
    turn_diffs::create_schema(conn)?;
    chat_fork::create_schema(conn)?;
    side_chat::create_schema(conn)?;
    provider_accounts::create_schema(conn)?;
    mobile_push::create_schema(conn)?;
    queued_turns::create_schema(conn)?;
    message_delivery::migrate(conn)?;
    provider_switch::create_schema(conn)?;
    context_handoff::create_schema(conn)?;
    restart_resumes::create_schema(conn)?;
    #[cfg(unix)]
    daemon_closes::create_schema(conn)?;
    #[cfg(windows)]
    layout_closes::create_schema(conn).map_err(|e| e.to_string())?;

    // Set (or advance) schema version. `IF NOT EXISTS` on every CREATE
    // above means re-running this on a v1 DB silently adds the new
    // table/indexes, so we just need to bump the stored version.
    let count: i32 = conn
        .query_row("SELECT COUNT(*) FROM schema_version", [], |row| row.get(0))
        .map_err(|e| format!("Failed to check schema version: {e}"))?;

    if count == 0 {
        conn.execute(
            "INSERT INTO schema_version (version) VALUES (?1)",
            params![SCHEMA_VERSION],
        )
        .map_err(|e| format!("Failed to set schema version: {e}"))?;
    } else {
        conn.execute(
            "UPDATE schema_version SET version = ?1",
            params![SCHEMA_VERSION],
        )
        .map_err(|e| format!("Failed to bump schema version: {e}"))?;
    }

    Ok(())
}

fn open_connection(path: &std::path::Path) -> Result<Connection, String> {
    let conn = Connection::open(path)
        .map_err(|e| format!("Failed to open database at {}: {e}", path.display()))?;
    // FULL syncs the WAL at each commit so acknowledged transcript and
    // selection writes remain durable across power loss, not just app crashes.
    // `busy_timeout` makes a second writer (the persistence worker racing an
    // IPC command, or a checkpoint) wait instead of failing with
    // SQLITE_BUSY immediately.
    conn.execute_batch(
        "PRAGMA journal_mode=WAL; \
         PRAGMA synchronous=FULL; \
         PRAGMA busy_timeout=5000; \
         PRAGMA foreign_keys=ON;",
    )
    .map_err(|e| format!("Failed to set PRAGMA: {e}"))?;
    Ok(conn)
}

pub fn init_database() -> Result<DatabaseStore, String> {
    let db_path = database_path().ok_or("Could not determine config directory")?;

    ensure_private_database_storage(&db_path)?;
    let conn = open_connection(&db_path)?;
    create_schema(&conn)?;
    // WAL and shared-memory files may have been created by the connection.
    ensure_private_database_storage(&db_path)?;

    eprintln!(
        "[codemux::database] SQLite initialized at {}",
        db_path.display()
    );

    Ok(DatabaseStore::from_connection(conn))
}

/// Convert arbitrary palette input into a safe FTS5 prefix query. Punctuation
/// becomes a separator and repeated terms are removed, so quotes/operators in
/// user input can never change the MATCH expression's grammar.
fn conversation_fts_query(query: &str) -> Option<String> {
    let mut terms = Vec::new();
    let mut current = String::new();
    let mut seen = HashSet::new();

    let mut finish_term = |current: &mut String| {
        if current.is_empty() {
            return;
        }
        let term = std::mem::take(current);
        if seen.insert(term.to_lowercase()) {
            terms.push(format!("\"{term}\"*"));
        }
    };

    for character in query.chars() {
        if character.is_alphanumeric() || character == '_' {
            current.push(character);
        } else {
            finish_term(&mut current);
        }
    }
    finish_term(&mut current);

    (!terms.is_empty()).then(|| terms.join(" AND "))
}

impl DatabaseStore {
    fn from_connection(conn: Connection) -> Self {
        Self {
            conn: Mutex::new(conn),
            rejected_auth_records: Mutex::new(HashSet::new()),
            verified_account_auth_records: Mutex::new(HashMap::new()),
        }
    }

    #[cfg(test)]
    pub(crate) fn test_file(path: &std::path::Path) -> Self {
        let conn = open_connection(path).unwrap();
        create_schema(&conn).unwrap();
        Self::from_connection(conn)
    }

    #[cfg(test)]
    pub(crate) fn test_set_query_only(&self, enabled: bool) {
        self.conn
            .lock()
            .unwrap()
            .execute_batch(if enabled { "PRAGMA query_only=ON" } else { "PRAGMA query_only=OFF" })
            .unwrap();
    }

    #[cfg(all(test, unix))]
    pub(crate) fn test_busy_handler(&self, handler: fn(i32) -> bool) {
        self.conn.lock().unwrap().busy_handler(Some(handler)).unwrap();
    }

    #[cfg(test)]
    pub(crate) fn test_query_only(&self, enabled: bool) {
        let statement = if enabled { "PRAGMA query_only=ON" } else { "PRAGMA query_only=OFF" };
        self.conn.lock().unwrap().execute_batch(statement).unwrap();
    }

    /// Create an in-memory database (fallback if file DB fails, and for tests).
    pub fn new_in_memory() -> Self {
        let conn = Connection::open_in_memory().expect("Failed to open in-memory database");
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
        create_schema(&conn).unwrap();
        Self::from_connection(conn)
    }
}

/// What a change that must survive a restart says when the backend runs on
/// the startup in-memory fallback.
pub(crate) const NOT_DURABLE: &str = "Codemux is running without its database (it fell back to memory when it started), so this change could not be saved. Restart Codemux and try again.";

/// A test database in a file, for code that refuses the in-memory fallback.
#[cfg(test)]
pub fn init_test_file_database(path: &std::path::Path) -> DatabaseStore {
    let conn = Connection::open(path).expect("Failed to open the test database file");
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    create_schema(&conn).unwrap();
    DatabaseStore::from_connection(conn)
}

#[cfg(test)]
pub fn init_test_database() -> DatabaseStore {
    let conn = Connection::open_in_memory().expect("Failed to open in-memory database");
    conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();
    create_schema(&conn).unwrap();
    DatabaseStore::from_connection(conn)
}

// ── Settings ──

impl DatabaseStore {
    pub fn get_setting(&self, key: &str) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT value FROM settings WHERE user_id = 'local' AND key = ?1",
            params![key],
            |row| row.get(0),
        )
        .ok()
    }

    pub fn set_setting(&self, key: &str, value: &str) -> Result<(), String> {
        Self::write_setting(&self.conn.lock().unwrap(), key, value)
    }

    fn write_setting(conn: &Connection, key: &str, value: &str) -> Result<(), String> {
        conn.execute(
            "INSERT INTO settings (user_id, key, value, updated_at) VALUES ('local', ?1, ?2, datetime('now'))
             ON CONFLICT(user_id, key) DO UPDATE SET value = ?2, updated_at = datetime('now')",
            params![key, value],
        )
        .map_err(|e| format!("Failed to set setting: {e}"))?;
        Ok(())
    }

    pub fn delete_setting(&self, key: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM settings WHERE user_id = 'local' AND key = ?1",
            params![key],
        )
        .map_err(|e| format!("Failed to delete setting: {e}"))?;
        Ok(())
    }

    pub fn get_all_settings(&self) -> HashMap<String, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare("SELECT key, value FROM settings WHERE user_id = 'local'")
            .unwrap();
        let rows = stmt
            .query_map([], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })
            .unwrap();
        rows.filter_map(|r| r.ok()).collect()
    }

    // ── UI State ──

    pub fn get_ui_state(&self, key: &str) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT value FROM ui_state WHERE user_id = 'local' AND key = ?1",
            params![key],
            |row| row.get(0),
        )
        .ok()
    }

    pub fn set_ui_state(&self, key: &str, value: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO ui_state (user_id, key, value) VALUES ('local', ?1, ?2)
             ON CONFLICT(user_id, key) DO UPDATE SET value = ?2",
            params![key, value],
        )
        .map_err(|e| format!("Failed to set ui_state: {e}"))?;
        Ok(())
    }

    /// Every `ui_state` key that starts with `prefix`. Unlike
    /// [`Self::get_ui_state`], a failed read is an error, not "none".
    pub fn ui_state_keys_with_prefix(&self, prefix: &str) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT key FROM ui_state
                 WHERE user_id = 'local' AND substr(key, 1, length(?1)) = ?1",
            )
            .map_err(|e| format!("Failed to list ui_state: {e}"))?;
        let keys = stmt
            .query_map(params![prefix], |row| row.get(0))
            .map_err(|e| format!("Failed to list ui_state: {e}"))?
            .collect::<Result<Vec<String>, _>>()
            .map_err(|e| format!("Failed to list ui_state: {e}"));
        keys
    }

    /// Delete every `ui_state` key that starts with `prefix`.
    pub fn delete_ui_state_with_prefix(&self, prefix: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM ui_state WHERE user_id = 'local' AND substr(key, 1, length(?1)) = ?1",
            params![prefix],
        )
        .map_err(|e| format!("Failed to delete ui_state: {e}"))?;
        Ok(())
    }

    pub fn delete_ui_state(&self, key: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM ui_state WHERE user_id = 'local' AND key = ?1",
            params![key],
        )
        .map_err(|e| format!("Failed to delete ui_state: {e}"))?;
        Ok(())
    }

    // ── Project Scripts ──

    pub fn get_project_scripts(&self, project_root: &str) -> Option<ProjectScripts> {
        self.get_project_scripts_at(&dunce::canonicalize(project_root).ok()?, None)
    }

    /// Load consent only for the directory to which Settings bound it.
    pub(crate) fn get_project_scripts_at(
        &self,
        project_root: &Path,
        held_directory: Option<&std::fs::File>,
    ) -> Option<ProjectScripts> {
        let key = format!("project.scripts:{}", project_root.to_str()?);
        let saved: ReviewedProjectScripts = serde_json::from_str(&self.get_setting(&key)?).ok()?;
        let expected = saved.reviewed_directory?;
        let actual = match held_directory {
            Some(directory) => ProjectDirectoryId::from_file(directory),
            None => ReviewedProjectRoot::open(project_root.to_path_buf()).ok()?.identity(),
        }?;
        (expected == actual).then_some(saved.scripts)
    }

    /// Settings holds the selected directory even when this is the first
    /// save. Unbound or replaced entries can be displayed for local review.
    pub(crate) fn project_scripts_for_settings(
        &self,
        project_root: &str,
    ) -> Result<(ProjectScripts, ReviewedProjectRoot, bool), String> {
        let canonical = dunce::canonicalize(project_root)
            .map_err(|error| format!("Could not resolve the selected project: {error}"))?;
        let root = ReviewedProjectRoot::open(canonical)
            .map_err(|error| format!("Could not open the selected project: {error}"))?;
        let identity = root.identity().ok_or(REVIEWED_PROJECT_CHANGED)?;
        let path = root.path.to_str().ok_or("Project root is not valid Unicode")?;
        if let Some(value) = self.get_setting(&format!("project.scripts:{path}")) {
            let saved: ReviewedProjectScripts =
                serde_json::from_str(&value).map_err(|error| error.to_string())?;
            let needs_review = saved.reviewed_directory != Some(identity);
            return Ok((saved.scripts, root, needs_review));
        }
        #[cfg(unix)]
        let draft = self.legacy_project_scripts_for_review(project_root, &root.path);
        #[cfg(windows)]
        let draft = project_script_paths::read_legacy(&self.conn.lock().unwrap(), &root.path);
        let needs_review = draft.is_some();
        Ok((draft.unwrap_or_default(), root, needs_review))
    }

    /// Find older Unix settings for review. Resolving a former alias can
    /// surface its contents, but it cannot grant automatic execution.
    #[cfg(unix)]
    fn legacy_project_scripts_for_review(
        &self,
        project_root: &str,
        canonical: &Path,
    ) -> Option<ProjectScripts> {
        let legacy_rows = {
            let conn = self.conn.lock().unwrap();
            let mut statement = conn
                .prepare(
                    "SELECT key, value FROM settings
                     WHERE user_id = 'local' AND key GLOB 'project.scripts:*'",
                )
                .ok()?;
            let rows = statement
                .query_map([], |row| Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?)))
                .ok()?;
            rows.collect::<Result<Vec<_>, _>>().ok()?
        };
        let mut selected_draft = None;
        let mut candidate: Option<ProjectScripts> = None;
        let mut ambiguous = false;
        for (key, value) in legacy_rows {
            let old_path = key.strip_prefix("project.scripts:")?;
            if !dunce::canonicalize(old_path).is_ok_and(|path| path == canonical) {
                continue;
            }
            let Ok(scripts) = serde_json::from_str::<ProjectScripts>(&value) else {
                continue;
            };
            if old_path == project_root {
                selected_draft = Some(scripts);
                continue;
            }
            ambiguous |= candidate.as_ref().is_some_and(|previous| previous != &scripts);
            candidate = Some(scripts);
        }
        selected_draft.or_else(|| if ambiguous { None } else { candidate })
    }

    pub fn set_project_scripts(
        &self,
        project_root: &str,
        scripts: &ProjectScripts,
    ) -> Result<(), String> {
        let (_, root, needs_review) = self.project_scripts_for_settings(project_root)?;
        if needs_review || !root.matches_path(Path::new(project_root)) {
            return Err(REVIEWED_PROJECT_CHANGED.into());
        }
        self.update_bound_project_scripts(&root, false, |_| scripts.clone())
    }

    pub(crate) fn set_project_run_script(
        &self,
        project_root: &str,
        run: String,
    ) -> Result<(), String> {
        let (_, root, needs_review) = self.project_scripts_for_settings(project_root)?;
        if needs_review {
            return Err(
                "Review saved project scripts in Settings before changing the Run command.".into(),
            );
        }
        if !root.matches_path(Path::new(project_root)) {
            return Err(REVIEWED_PROJECT_CHANGED.into());
        }
        self.update_bound_project_scripts(&root, false, |mut current| {
            current.run = Some(run);
            current
        })
    }

    /// Merge edits from one Settings editor into the current commands. An
    /// explicit approval writes the reviewed configuration as a whole.
    pub(crate) fn save_reviewed_project_scripts(
        &self,
        root: &ReviewedProjectRoot,
        scripts: &ProjectScripts,
        baseline: &ProjectScripts,
        reviewed: bool,
    ) -> Result<(), String> {
        self.update_bound_project_scripts(root, reviewed, |mut current| {
            if reviewed {
                return scripts.clone();
            }
            if scripts.setup != baseline.setup {
                current.setup.clone_from(&scripts.setup);
            }
            if scripts.teardown != baseline.teardown {
                current.teardown.clone_from(&scripts.teardown);
            }
            if scripts.run != baseline.run {
                current.run.clone_from(&scripts.run);
            }
            if scripts.worktree_includes != baseline.worktree_includes {
                current.worktree_includes.clone_from(&scripts.worktree_includes);
            }
            current
        })
    }

    /// Read and update the project's commands in one transaction, using the
    /// held directory to enforce the same local consent checks for each writer.
    fn update_bound_project_scripts(
        &self,
        root: &ReviewedProjectRoot,
        reviewed: bool,
        update: impl FnOnce(ProjectScripts) -> ProjectScripts,
    ) -> Result<(), String> {
        let identity = root.identity().ok_or(REVIEWED_PROJECT_CHANGED)?;
        if !root.matches_path(&root.path) {
            return Err(REVIEWED_PROJECT_CHANGED.into());
        }
        let path = root.path.to_str().ok_or("Project root is not valid Unicode")?;
        let key = format!("project.scripts:{path}");
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| error.to_string())?;
        let previous = transaction
            .query_row(
                "SELECT value FROM settings WHERE user_id = 'local' AND key = ?1",
                params![key],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| error.to_string())?
            .map(|value| serde_json::from_str::<ReviewedProjectScripts>(&value))
            .transpose()
            .map_err(|error| error.to_string())?;
        let already_bound = previous
            .as_ref()
            .is_some_and(|saved| saved.reviewed_directory == Some(identity));
        // A review that was needed at load time becomes stale when another
        // editor approves the same directory. Ordinary edits require consent.
        if (reviewed && already_bound) || (!reviewed && previous.is_some() && !already_bound) {
            return Err(REVIEWED_PROJECT_CHANGED.into());
        }

        let value = serde_json::to_string(&ReviewedProjectScripts {
            scripts: update(previous.map(|saved| saved.scripts).unwrap_or_default()),
            reviewed_directory: Some(identity),
        })
        .map_err(|error| error.to_string())?;
        Self::write_setting(&transaction, &key, &value)?;
        transaction.commit().map_err(|error| error.to_string())
    }

    // ── Recent Projects ──

    pub fn add_recent_project(&self, path: &str, name: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO recent_projects (user_id, path, name, last_opened_at) VALUES ('local', ?1, ?2, datetime('now'))
             ON CONFLICT(user_id, path) DO UPDATE SET name = ?2, last_opened_at = datetime('now')",
            params![path, name],
        )
        .map_err(|e| format!("Failed to add recent project: {e}"))?;
        Ok(())
    }

    pub fn get_recent_projects(&self, limit: u32) -> Vec<RecentProject> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT path, name, last_opened_at FROM recent_projects
                 WHERE user_id = 'local' ORDER BY last_opened_at DESC, id DESC LIMIT ?1",
            )
            .unwrap();
        stmt.query_map(params![limit], |row| {
            Ok(RecentProject {
                path: row.get(0)?,
                name: row.get(1)?,
                last_opened_at: row.get(2)?,
            })
        })
        .unwrap()
        .filter_map(|r| r.ok())
        .collect()
    }
}

// ── Hosts (Step 2 of cloud push) ──
//
// CRUD over the `hosts` table. Soft-delete semantics: `delete_host`
// stamps `deleted_at` rather than removing the row, so the sync layer
// has a tombstone to push. `purge_synced_deletes` is called by the
// sync layer after a successful round-trip to physically remove
// already-acknowledged tombstones.
//
// SSH credentials live in `~/.ssh/`, never here. This table holds
// identity only.

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct HostRecord {
    pub id: i64,
    pub server_id: Option<String>,
    pub name: String,
    pub ssh_target: String,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub dirty: bool,
    /// Local-only: RFC 3339 of the last tick on which this install
    /// reached the host over SSH. Never synced.
    pub last_seen_at: Option<String>,
    /// Local-only: last workspace-disk measurement the host reported,
    /// and when. Never synced.
    pub disk_bytes: Option<u64>,
    pub disk_measured_at: Option<String>,
}

/// Column list every `HostRecord` SELECT must use, in `row_to_host` order.
const HOST_COLUMNS: &str = "id, server_id, name, ssh_target, created_at, updated_at, deleted_at, dirty, \
     last_seen_at, disk_bytes, disk_measured_at";

impl DatabaseStore {
    /// Insert a new host. Marked dirty so the next sync round-trip pushes it.
    pub fn insert_host(&self, name: &str, ssh_target: &str) -> Result<HostRecord, String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO hosts (user_id, name, ssh_target, dirty)
             VALUES ('local', ?1, ?2, 1)",
            params![name, ssh_target],
        )
        .map_err(|e| format!("Failed to insert host: {e}"))?;
        let id = conn.last_insert_rowid();
        conn.query_row(
            &format!("SELECT {HOST_COLUMNS}
             FROM hosts WHERE id = ?1"),
            params![id],
            row_to_host,
        )
        .map_err(|e| format!("Failed to re-read inserted host: {e}"))
    }

    /// Return all non-deleted hosts for the local user.
    pub fn list_hosts(&self) -> Vec<HostRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            &format!("SELECT {HOST_COLUMNS}
             FROM hosts
             WHERE user_id = 'local' AND deleted_at IS NULL
             ORDER BY name COLLATE NOCASE ASC"),
        ) {
            Ok(s) => s,
            Err(error) => {
                eprintln!("[codemux::database] list_hosts prepare failed: {error}");
                return Vec::new();
            }
        };
        let rows = match stmt.query_map([], row_to_host) {
            Ok(r) => r,
            Err(error) => {
                eprintln!("[codemux::database] list_hosts query_map failed: {error}");
                return Vec::new();
            }
        };
        rows.filter_map(|r| r.ok()).collect()
    }

    /// Return every host row including soft-deleted tombstones — used
    /// by the sync layer to push pending deletions to the server.
    pub fn list_hosts_for_sync(&self) -> Vec<HostRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            &format!("SELECT {HOST_COLUMNS}
             FROM hosts WHERE user_id = 'local'"),
        ) {
            Ok(s) => s,
            Err(error) => {
                eprintln!("[codemux::database] list_hosts_for_sync prepare failed: {error}");
                return Vec::new();
            }
        };
        let rows = match stmt.query_map([], row_to_host) {
            Ok(r) => r,
            Err(error) => {
                eprintln!("[codemux::database] list_hosts_for_sync query_map failed: {error}");
                return Vec::new();
            }
        };
        rows.filter_map(|r| r.ok()).collect()
    }

    /// Return only rows with unpushed changes (dirty=1). Used by the
    /// sync layer's "push my deltas" step so we don't re-upload rows
    /// that already match the server.
    pub fn list_dirty_hosts(&self) -> Vec<HostRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            &format!("SELECT {HOST_COLUMNS}
             FROM hosts WHERE user_id = 'local' AND dirty = 1"),
        ) {
            Ok(s) => s,
            Err(error) => {
                eprintln!("[codemux::database] list_dirty_hosts prepare failed: {error}");
                return Vec::new();
            }
        };
        let rows = match stmt.query_map([], row_to_host) {
            Ok(r) => r,
            Err(error) => {
                eprintln!("[codemux::database] list_dirty_hosts query_map failed: {error}");
                return Vec::new();
            }
        };
        rows.filter_map(|r| r.ok()).collect()
    }

    pub fn update_host(&self, id: i64, name: &str, ssh_target: &str) -> Result<HostRecord, String> {
        let conn = self.conn.lock().unwrap();
        let affected = conn
            .execute(
                "UPDATE hosts
                 SET name = ?1, ssh_target = ?2, updated_at = datetime('now'), dirty = 1
                 WHERE id = ?3 AND user_id = 'local' AND deleted_at IS NULL",
                params![name, ssh_target, id],
            )
            .map_err(|e| format!("Failed to update host: {e}"))?;
        if affected == 0 {
            return Err(format!("No host with id {id}"));
        }
        conn.query_row(
            &format!("SELECT {HOST_COLUMNS}
             FROM hosts WHERE id = ?1"),
            params![id],
            row_to_host,
        )
        .map_err(|e| format!("Failed to re-read updated host: {e}"))
    }

    /// Soft-delete: stamp `deleted_at` and mark dirty so the next sync
    /// pushes the tombstone. The row stays in the DB until
    /// `purge_synced_deletes` runs.
    pub fn delete_host(&self, id: i64) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let affected = conn
            .execute(
                "UPDATE hosts
                 SET deleted_at = datetime('now'), updated_at = datetime('now'), dirty = 1
                 WHERE id = ?1 AND user_id = 'local' AND deleted_at IS NULL",
                params![id],
            )
            .map_err(|e| format!("Failed to soft-delete host: {e}"))?;
        if affected == 0 {
            return Err(format!("No host with id {id}"));
        }
        Ok(())
    }

    /// Stamp the local-only observation columns after a tick on which
    /// the host answered. `disk_bytes` is `Some` only when the host
    /// reported a fresh measurement; `None` leaves the previous figure
    /// and its timestamp alone. Deliberately touches neither `dirty` nor
    /// `updated_at`: these columns are this install's private view and
    /// must not trigger a sync push.
    pub fn record_host_seen(
        &self,
        id: i64,
        seen_at: &str,
        disk_bytes: Option<u64>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE hosts
             SET last_seen_at = ?1,
                 disk_bytes = COALESCE(?2, disk_bytes),
                 disk_measured_at = CASE WHEN ?2 IS NULL THEN disk_measured_at ELSE ?1 END
             WHERE id = ?3",
            params![seen_at, disk_bytes.map(|b| b as i64), id],
        )
        .map_err(|e| format!("Failed to record host observation: {e}"))?;
        Ok(())
    }

    /// Record a successful push of `pushed`, stamping `server_id` if this
    /// was the first upload. The dirty flag clears only while the row
    /// still holds what was sent: an edit or delete made while the
    /// request was in flight stays dirty for the next push, instead of
    /// being reverted by the next pull.
    pub fn mark_host_synced(&self, pushed: &HostRecord, server_id: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE hosts
             SET server_id = COALESCE(?1, server_id),
                 dirty = CASE
                     WHEN name IS ?2 AND ssh_target IS ?3 AND deleted_at IS ?4 THEN 0
                     ELSE dirty
                 END
             WHERE id = ?5",
            params![
                server_id,
                pushed.name,
                pushed.ssh_target,
                pushed.deleted_at,
                pushed.id
            ],
        )
        .map_err(|e| format!("Failed to mark host synced: {e}"))?;
        Ok(())
    }

    /// Hard-delete tombstones the server has confirmed it removed. Safe
    /// to call after a successful sync round-trip; no-op when nothing
    /// matches.
    pub fn purge_acknowledged_deletes(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM hosts WHERE deleted_at IS NOT NULL AND dirty = 0",
            [],
        )
        .map_err(|e| format!("Failed to purge tombstones: {e}"))?;
        Ok(())
    }

    /// Upsert a row received from the server. If a local row already
    /// exists with the same `server_id`, update in place; otherwise
    /// insert. Always marked `dirty = 0` because this row came from the
    /// server. The UPDATE names its columns so the local-only
    /// observation columns (`last_seen_at`, `disk_bytes`,
    /// `disk_measured_at`) survive every pull.
    ///
    /// A local row with unpushed changes (`dirty = 1`) is left alone:
    /// the server copy predates the user's edit or delete, and the next
    /// push sends it. Checked here, under the connection lock, so an
    /// edit that lands mid-pull is covered too.
    pub fn upsert_host_from_server(
        &self,
        server_id: &str,
        name: &str,
        ssh_target: &str,
        created_at: &str,
        updated_at: &str,
        deleted_at: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        // Try to update an existing row first.
        let updated = conn
            .execute(
                "UPDATE hosts
                 SET name = ?1, ssh_target = ?2, created_at = ?3, updated_at = ?4,
                     deleted_at = ?5, dirty = 0
                 WHERE user_id = 'local' AND server_id = ?6 AND dirty = 0",
                params![name, ssh_target, created_at, updated_at, deleted_at, server_id],
            )
            .map_err(|e| format!("Failed to update host from server: {e}"))?;
        if updated > 0 {
            return Ok(());
        }
        // Nothing updated: either the row is new to this install, or it
        // exists with local changes pending. Only the former is inserted.
        let exists: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM hosts WHERE user_id = 'local' AND server_id = ?1)",
                params![server_id],
                |row| row.get(0),
            )
            .map_err(|e| format!("Failed to look up host from server: {e}"))?;
        if !exists {
            conn.execute(
                "INSERT INTO hosts (user_id, server_id, name, ssh_target, created_at, updated_at, deleted_at, dirty)
                 VALUES ('local', ?1, ?2, ?3, ?4, ?5, ?6, 0)",
                params![server_id, name, ssh_target, created_at, updated_at, deleted_at],
            )
            .map_err(|e| format!("Failed to insert host from server: {e}"))?;
        }
        Ok(())
    }
}

fn row_to_host(row: &rusqlite::Row<'_>) -> rusqlite::Result<HostRecord> {
    let dirty_int: i64 = row.get(7)?;
    Ok(HostRecord {
        id: row.get(0)?,
        server_id: row.get(1)?,
        name: row.get(2)?,
        ssh_target: row.get(3)?,
        created_at: row.get(4)?,
        updated_at: row.get(5)?,
        deleted_at: row.get(6)?,
        dirty: dirty_int != 0,
        last_seen_at: row.get(8)?,
        disk_bytes: row
            .get::<_, Option<i64>>(9)?
            .and_then(|b| u64::try_from(b).ok()),
        disk_measured_at: row.get(10)?,
    })
}

// ─── Workspaces sync mirror (cross-device workspace registry) ────
//
// This is the local-side mirror of the server-side `codemux_workspaces`
// table. It is *separate* from `workspace_state` because the two
// concerns are different: `workspace_state` holds per-device runtime
// UI state (tab order, collapse, last_active_at); `workspaces_sync`
// holds the synced identity (title, host, project, branch) that
// crosses the account-wide network boundary.
//
// `workspace_id` is the local id from `next_id` when this row was
// either created locally OR adopted from a sync-pulled row. NULL
// means the row was pulled but not yet adopted (the user hasn't
// clicked "Pull to this device" on it).
//
// Lookup paths the sync layer + the UI need:
// - by local workspace_id (after a local mutation, find the synced row to mark dirty)
// - by server_id (after a sync pull, upsert the matching local row)
// - dirty list (push only rows that changed since last sync)
// - all-non-deleted (overview UI render)
//
// The shape mirrors `hosts` 1:1 so the sync client can mostly copy
// the existing pattern.

#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct WorkspaceSyncRecord {
    pub id: i64,
    pub server_id: Option<String>,
    /// Local workspace_id (the `WorkspaceSnapshot.workspace_id` value).
    /// None when the row was pulled from a sibling device and we have
    /// not adopted it locally yet.
    pub workspace_id: Option<String>,
    pub title: String,
    /// Server-side host id (matches `hosts.server_id`). None = local
    /// to the device that authored the row.
    pub host_server_id: Option<String>,
    pub project_path: Option<String>,
    pub project_remote: Option<String>,
    pub git_branch: Option<String>,
    /// Workspace git HEAD sha at the last reconcile. Phase-4
    /// divergence detection compares this across devices: when the
    /// same (project_remote, git_branch) pair has different head
    /// shas on multiple devices, the overview surfaces a warning
    /// chip. None for new rows that haven't been reconciled yet,
    /// or for rows whose worktree had no commits.
    pub git_head_sha: Option<String>,
    /// Stable UUID assigned by the remote daemon
    /// (`remote::workspace::Workspace.id`) when the desktop's
    /// host-inventory poller discovered this row. Lets the poller's
    /// reconcile step recognise the same remote workspace across
    /// repeated polls — without it, every poll would create a fresh
    /// sync row. Always `None` on rows that originated on this device
    /// or arrived purely via cloud pull (the cloud schema does not
    /// carry `origin_uid` today).
    pub origin_uid: Option<String>,
    /// Deterministic project identity (`UUIDv5`), see
    /// `crate::project_identity`. Local-only column today: set by the
    /// host-inventory poller from the daemon registry; null for rows
    /// that arrived purely via cloud pull or originated locally before
    /// Phase 2 stamps `WorkspaceSnapshot`.
    pub project_uid: Option<String>,
    /// `"main"` | `"worktree"`. Local-only column, same lifecycle as
    /// `project_uid`.
    pub workspace_kind: Option<String>,
    /// The workspace's ACTUAL absolute path on the originating host, as
    /// reported by the remote daemon (`remote::workspace::Workspace.path`).
    /// Set only by the host-inventory poller for remote-discovered rows;
    /// null otherwise. This is the authoritative rsync source for pulling
    /// an agent-created workspace back — unlike `project_path` (which is
    /// the project root, not the worktree dir) and unlike the reconstructed
    /// `~/.codemux/worktrees/<project>/<branch>` convention (which only
    /// matches workspaces the desktop *pushed*, not ones the agent created
    /// at an arbitrary path on the host). Local-only column, same
    /// lifecycle as `origin_uid`; survives cloud pulls untouched.
    pub origin_path: Option<String>,
    /// The repo's default branch from the daemon poller (`origin/HEAD` →
    /// main/master → current). Local-only column, same lifecycle as
    /// `origin_path` — set by the host-inventory poller, NOT sent to the
    /// cloud, survives cloud pulls untouched. Lets a pull land a repo ROOT
    /// on the right branch and protect it even when `git_branch` is null.
    pub default_branch: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub dirty: bool,
}

impl DatabaseStore {
    /// Insert a freshly-created local workspace into the sync mirror.
    /// Marked dirty so the next push uploads it. Returns the row so
    /// callers can stash the assigned local sync `id` if useful.
    pub fn insert_workspace_sync(
        &self,
        workspace_id: &str,
        title: &str,
        host_server_id: Option<&str>,
        project_path: Option<&str>,
        project_remote: Option<&str>,
        git_branch: Option<&str>,
        git_head_sha: Option<&str>,
        project_uid: Option<&str>,
        workspace_kind: Option<&str>,
    ) -> Result<WorkspaceSyncRecord, String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO workspaces_sync
                (user_id, workspace_id, title, host_server_id,
                 project_path, project_remote, git_branch, git_head_sha,
                 project_uid, workspace_kind, dirty)
             VALUES ('local', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1)",
            params![
                workspace_id,
                title,
                host_server_id,
                project_path,
                project_remote,
                git_branch,
                git_head_sha,
                project_uid,
                workspace_kind,
            ],
        )
        .map_err(|e| format!("Failed to insert workspace sync row: {e}"))?;
        let id = conn.last_insert_rowid();
        conn.query_row(
            "SELECT id, server_id, workspace_id, title, host_server_id,
                    project_path, project_remote, git_branch, git_head_sha,
                    created_at, updated_at, deleted_at, dirty, origin_uid, project_uid, workspace_kind, origin_path, default_branch
             FROM workspaces_sync WHERE id = ?1",
            params![id],
            row_to_workspace_sync,
        )
        .map_err(|e| format!("Failed to re-read inserted workspace sync row: {e}"))
    }

    /// Update a workspace sync row keyed by the local `workspace_id`.
    /// Bumps `updated_at` and sets `dirty = 1`. No-op if the row is
    /// already soft-deleted (matching the hosts/automations pattern).
    pub fn update_workspace_sync_by_workspace_id(
        &self,
        workspace_id: &str,
        title: &str,
        host_server_id: Option<&str>,
        project_path: Option<&str>,
        project_remote: Option<&str>,
        git_branch: Option<&str>,
        git_head_sha: Option<&str>,
        project_uid: Option<&str>,
        workspace_kind: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE workspaces_sync
             SET title = ?1, host_server_id = ?2, project_path = ?3,
                 project_remote = ?4, git_branch = ?5, git_head_sha = ?6,
                 project_uid = ?7, workspace_kind = ?8,
                 updated_at = datetime('now'), dirty = 1
             WHERE user_id = 'local' AND workspace_id = ?9
               AND deleted_at IS NULL",
            params![
                title,
                host_server_id,
                project_path,
                project_remote,
                git_branch,
                git_head_sha,
                project_uid,
                workspace_kind,
                workspace_id,
            ],
        )
        .map_err(|e| format!("Failed to update workspace sync row: {e}"))?;
        Ok(())
    }

    /// Soft-delete a workspace sync row by local workspace_id. Sets
    /// `deleted_at = now`, `updated_at = now`, `dirty = 1`. The next
    /// push DELETEs the server row; `purge_acknowledged_workspace_sync_deletes`
    /// then hard-deletes the local tombstone.
    pub fn soft_delete_workspace_sync_by_workspace_id(
        &self,
        workspace_id: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE workspaces_sync
             SET deleted_at = datetime('now'),
                 updated_at = datetime('now'), dirty = 1
             WHERE user_id = 'local' AND workspace_id = ?1
               AND deleted_at IS NULL",
            params![workspace_id],
        )
        .map_err(|e| format!("Failed to soft-delete workspace sync row: {e}"))?;
        Ok(())
    }

    /// List every non-deleted workspace sync row (live + pulled-but-
    /// unadopted). UI uses this to render the overview, including
    /// workspaces that only exist on other devices.
    pub fn list_workspaces_sync(&self) -> Vec<WorkspaceSyncRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            "SELECT id, server_id, workspace_id, title, host_server_id,
                    project_path, project_remote, git_branch, git_head_sha,
                    created_at, updated_at, deleted_at, dirty, origin_uid, project_uid, workspace_kind, origin_path, default_branch
             FROM workspaces_sync
             WHERE user_id = 'local' AND deleted_at IS NULL
             ORDER BY updated_at DESC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([], row_to_workspace_sync)
            .map(|rows| rows.filter_map(|r| r.ok()).collect())
            .unwrap_or_default()
    }

    /// List EVERY row including tombstones — used by the pull sweep
    /// to detect rows whose server_id is no longer in the API response.
    pub fn list_workspaces_sync_for_sync(&self) -> Vec<WorkspaceSyncRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            "SELECT id, server_id, workspace_id, title, host_server_id,
                    project_path, project_remote, git_branch, git_head_sha,
                    created_at, updated_at, deleted_at, dirty, origin_uid, project_uid, workspace_kind, origin_path, default_branch
             FROM workspaces_sync
             WHERE user_id = 'local'",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([], row_to_workspace_sync)
            .map(|rows| rows.filter_map(|r| r.ok()).collect())
            .unwrap_or_default()
    }

    /// List only `dirty = 1` rows — the push loop walks this.
    pub fn list_dirty_workspaces_sync(&self) -> Vec<WorkspaceSyncRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            "SELECT id, server_id, workspace_id, title, host_server_id,
                    project_path, project_remote, git_branch, git_head_sha,
                    created_at, updated_at, deleted_at, dirty, origin_uid, project_uid, workspace_kind, origin_path, default_branch
             FROM workspaces_sync
             WHERE user_id = 'local' AND dirty = 1",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map([], row_to_workspace_sync)
            .map(|rows| rows.filter_map(|r| r.ok()).collect())
            .unwrap_or_default()
    }

    /// Clear dirty only if the linked row still matches the acknowledged write.
    pub(crate) fn mark_workspace_sync_pushed(
        &self,
        pushed: &WorkspaceSyncRecord,
    ) -> Result<(), String> {
        self.finish_workspace_sync_push(pushed, false)
    }

    /// Accept a confirmed server deletion if the PATCH snapshot still matches.
    pub(crate) fn mark_workspace_sync_missing(
        &self,
        pushed: &WorkspaceSyncRecord,
    ) -> Result<(), String> {
        self.finish_workspace_sync_push(pushed, true)
    }

    fn finish_workspace_sync_push(
        &self,
        pushed: &WorkspaceSyncRecord,
        missing: bool,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE workspaces_sync SET dirty = 0,
                 deleted_at = CASE WHEN ?1 THEN datetime('now') ELSE deleted_at END,
                 updated_at = CASE WHEN ?1 THEN datetime('now') ELSE updated_at END
             WHERE id = ?2 AND server_id = ?3
               AND title IS ?4 AND host_server_id IS ?5 AND project_path IS ?6
               AND project_remote IS ?7 AND git_branch IS ?8 AND git_head_sha IS ?9
               AND project_uid IS ?10 AND workspace_kind IS ?11 AND deleted_at IS ?12",
            params![
                missing,
                pushed.id,
                pushed.server_id,
                pushed.title,
                pushed.host_server_id,
                pushed.project_path,
                pushed.project_remote,
                pushed.git_branch,
                pushed.git_head_sha,
                pushed.project_uid,
                pushed.workspace_kind,
                pushed.deleted_at,
            ],
        )
        .map_err(|e| format!("Failed to acknowledge workspace sync row: {e}"))?;
        Ok(())
    }

    /// Clear dirty and optionally stamp the server ID.
    pub fn mark_workspace_sync_synced(
        &self,
        id: i64,
        server_id: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        if let Some(sid) = server_id {
            conn.execute(
                "UPDATE workspaces_sync SET dirty = 0, server_id = ?1 WHERE id = ?2",
                params![sid, id],
            )
        } else {
            conn.execute(
                "UPDATE workspaces_sync SET dirty = 0 WHERE id = ?1",
                params![id],
            )
        }
        .map_err(|e| format!("Failed to mark workspace sync row synced: {e}"))?;
        Ok(())
    }

    /// Hard-delete tombstones the server has acknowledged. Called at
    /// the end of every push pass.
    pub fn purge_acknowledged_workspace_sync_deletes(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM workspaces_sync
             WHERE deleted_at IS NOT NULL AND dirty = 0",
            [],
        )
        .map_err(|e| format!("Failed to purge workspace sync tombstones: {e}"))?;
        Ok(())
    }

    /// Idempotent upsert from a server pull. Writes clean rows.
    /// Does NOT clobber the local `workspace_id` if one is already
    /// stamped — adoption is sticky.
    ///
    /// A local row with unpushed changes (`dirty = 1`) is left alone:
    /// the server copy predates the local edit or delete, and the next
    /// push sends it. Checked here, under the connection lock, so an
    /// edit that lands mid-pull is covered too.
    pub fn upsert_workspace_sync_from_server(
        &self,
        server_id: &str,
        title: &str,
        host_server_id: Option<&str>,
        project_path: Option<&str>,
        project_remote: Option<&str>,
        git_branch: Option<&str>,
        git_head_sha: Option<&str>,
        created_at: &str,
        updated_at: &str,
        deleted_at: Option<&str>,
        project_uid: Option<&str>,
        workspace_kind: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let updated = conn
            .execute(
                // `project_uid`/`workspace_kind` are server-authoritative
                // ONLY when the server actually has a value. A null from
                // the cloud must never clobber a known-good local identity
                // that the host-inventory poller derived (the cloud schema
                // may carry null for older rows). COALESCE(server, local)
                // keeps the local value when the server's is null.
                "UPDATE workspaces_sync
                 SET title = ?1, host_server_id = ?2, project_path = ?3,
                     project_remote = ?4, git_branch = ?5, git_head_sha = ?6,
                     created_at = ?7, updated_at = ?8,
                     deleted_at = ?9,
                     project_uid = COALESCE(?11, project_uid),
                     workspace_kind = COALESCE(?12, workspace_kind),
                     dirty = 0
                 WHERE user_id = 'local' AND server_id = ?10 AND dirty = 0",
                params![
                    title,
                    host_server_id,
                    project_path,
                    project_remote,
                    git_branch,
                    git_head_sha,
                    created_at,
                    updated_at,
                    deleted_at,
                    server_id,
                    project_uid,
                    workspace_kind,
                ],
            )
            .map_err(|e| format!("Failed to update workspace sync from server: {e}"))?;
        if updated == 0 {
            // A dirty match was intentionally left alone.
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM workspaces_sync WHERE user_id = 'local' AND server_id = ?1)",
                    params![server_id],
                    |row| row.get(0),
                )
                .map_err(|e| format!("Failed to look up workspace sync from server: {e}"))?;
            if exists {
                return Ok(());
            }

            conn.execute(
                "INSERT INTO workspaces_sync
                    (user_id, server_id, workspace_id, title, host_server_id,
                     project_path, project_remote, git_branch, git_head_sha,
                     created_at, updated_at, deleted_at,
                     project_uid, workspace_kind, dirty)
                 VALUES ('local', ?1, NULL, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                         ?11, ?12, 0)",
                params![
                    server_id,
                    title,
                    host_server_id,
                    project_path,
                    project_remote,
                    git_branch,
                    git_head_sha,
                    created_at,
                    updated_at,
                    deleted_at,
                    project_uid,
                    workspace_kind,
                ],
            )
            .map_err(|e| format!("Failed to insert workspace sync from server: {e}"))?;
        }
        Ok(())
    }

    /// Stamp a local workspace_id onto a previously-pulled row (used
    /// when adopting a synced workspace into this device's app_state).
    pub fn link_workspace_sync_to_local(
        &self,
        server_id: &str,
        workspace_id: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE workspaces_sync
             SET workspace_id = ?1, updated_at = datetime('now')
             WHERE user_id = 'local' AND server_id = ?2",
            params![workspace_id, server_id],
        )
        .map_err(|e| format!("Failed to link workspace sync row to local: {e}"))?;
        Ok(())
    }

    /// Revert a sync row back to a sibling/remote-only row by clearing
    /// its local `workspace_id` link (set NULL). Used to ROLL BACK an
    /// optimistic adoption whose pull failed: the row must become a
    /// re-pullable sibling again rather than stay linked to a shell
    /// that was torn down — otherwise `reconcile_from_snapshot` would
    /// see a linked row with no live workspace and soft-delete
    /// (tombstone) it, making the workspace vanish from the overview
    /// instead of staying available to retry. We deliberately do NOT
    /// mark the row dirty: clearing a local-only link is not a change
    /// the cloud needs to hear about (the row's server_id/identity is
    /// unchanged), and the next inventory poll keeps it fresh.
    pub fn unlink_workspace_sync_from_local(&self, server_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE workspaces_sync
             SET workspace_id = NULL, updated_at = datetime('now')
             WHERE user_id = 'local' AND server_id = ?1",
            params![server_id],
        )
        .map_err(|e| format!("Failed to unlink workspace sync row: {e}"))?;
        Ok(())
    }

    // ── Host-inventory auto-publish helpers ─────────────────────────
    //
    // The desktop's host-inventory poller (see `hosts_inventory.rs`)
    // periodically SSHes every configured host, fetches the remote
    // daemon's workspace list, and reconciles it into the local
    // `workspaces_sync` table as sibling-only rows (no local
    // `workspace_id`, dirty=1) so the next `push()` tick uploads them
    // to the cloud and other devices see them in the overview.
    //
    // Identity contract for these rows:
    //
    // - `host_server_id` = the configured host's `server_id` (the
    //   stable cross-device host identity). Required.
    // - `origin_uid`     = `remote::workspace::Workspace.id` (a UUID
    //   assigned by the host's daemon at workspace-create time).
    //   Required. Lets repeated polls update-in-place instead of
    //   creating duplicate rows.
    // - `workspace_id`   = NULL until the user adopts the row via
    //   "Pull to this device".
    //
    // The cloud schema does not carry `origin_uid` today; it stays
    // local-only. Cross-device dedupe (two laptops both polling the
    // same host) is best-effort by `find_remote_discovered_by_origin`
    // alone — if Device B has not yet pulled the row Device A
    // published, B may briefly create a parallel row that converges
    // on the next pull cycle. Acceptable for v1; tracked in the docs.

    /// Find a remote-discovered sync row by `(host_server_id,
    /// origin_uid)`. Used by the inventory reconcile to decide
    /// insert-vs-update-in-place per poll tick.
    ///
    /// Returns `None` if no row with that pair exists, including the
    /// case where a row exists with the same `origin_uid` but a
    /// different `host_server_id` (the same UUID on two different
    /// hosts must be treated as two distinct workspaces — UUIDs are
    /// only unique within one host's registry, never assumed unique
    /// across hosts).
    pub fn find_workspace_sync_by_host_and_origin_uid(
        &self,
        host_server_id: &str,
        origin_uid: &str,
    ) -> Option<WorkspaceSyncRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, server_id, workspace_id, title, host_server_id,
                        project_path, project_remote, git_branch, git_head_sha,
                        created_at, updated_at, deleted_at, dirty, origin_uid,
                        project_uid, workspace_kind, origin_path, default_branch
                 FROM workspaces_sync
                 WHERE user_id = 'local'
                   AND host_server_id = ?1
                   AND origin_uid = ?2
                   AND deleted_at IS NULL
                 LIMIT 1",
            )
            .ok()?;
        stmt.query_row(params![host_server_id, origin_uid], row_to_workspace_sync)
            .ok()
    }

    /// Insert a sibling-only sync row discovered by polling a host's
    /// inventory. `workspace_id` is intentionally NULL — the row is
    /// only adopted as a local workspace when the user clicks "Pull
    /// to this device". `dirty=1` so the next `push()` tick uploads
    /// it to the cloud and other devices of the same account see it.
    ///
    /// `host_server_id` and `origin_uid` together identify the row
    /// uniquely on this device (see `find_workspace_sync_by_host_and_origin_uid`).
    pub fn insert_remote_discovered_workspace_sync(
        &self,
        host_server_id: &str,
        origin_uid: &str,
        title: &str,
        project_path: Option<&str>,
        project_remote: Option<&str>,
        git_branch: Option<&str>,
        project_uid: Option<&str>,
        workspace_kind: Option<&str>,
        origin_path: Option<&str>,
        default_branch: Option<&str>,
    ) -> Result<WorkspaceSyncRecord, String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO workspaces_sync
                (user_id, workspace_id, title, host_server_id,
                 project_path, project_remote, git_branch, origin_uid,
                 project_uid, workspace_kind, origin_path, default_branch, dirty)
             VALUES ('local', NULL, ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 1)",
            params![
                title,
                host_server_id,
                project_path,
                project_remote,
                git_branch,
                origin_uid,
                project_uid,
                workspace_kind,
                origin_path,
                default_branch,
            ],
        )
        .map_err(|e| format!("Failed to insert remote-discovered workspace sync row: {e}"))?;
        let id = conn.last_insert_rowid();
        conn.query_row(
            "SELECT id, server_id, workspace_id, title, host_server_id,
                    project_path, project_remote, git_branch, git_head_sha,
                    created_at, updated_at, deleted_at, dirty, origin_uid, project_uid, workspace_kind, origin_path, default_branch
             FROM workspaces_sync WHERE id = ?1",
            params![id],
            row_to_workspace_sync,
        )
        .map_err(|e| format!("Failed to re-read inserted remote-discovered row: {e}"))
    }

    /// Update mutable fields of a remote-discovered row (matched by
    /// the row's primary `id`). Bumps `updated_at` and marks
    /// `dirty=1` so the next push propagates the change. No-op on
    /// soft-deleted rows, matching `update_workspace_sync_by_workspace_id`.
    ///
    /// Note we deliberately do NOT touch `host_server_id` or
    /// `origin_uid` — those define the row's identity and must be
    /// stable across reconciles.
    pub fn update_remote_discovered_workspace_sync(
        &self,
        id: i64,
        title: &str,
        project_path: Option<&str>,
        project_remote: Option<&str>,
        git_branch: Option<&str>,
        project_uid: Option<&str>,
        workspace_kind: Option<&str>,
        origin_path: Option<&str>,
        default_branch: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE workspaces_sync
             SET title = ?1, project_path = ?2,
                 project_remote = ?3, git_branch = ?4,
                 project_uid = ?5, workspace_kind = ?6,
                 origin_path = ?8, default_branch = ?9,
                 updated_at = datetime('now'), dirty = 1
             WHERE id = ?7 AND deleted_at IS NULL",
            params![
                title,
                project_path,
                project_remote,
                git_branch,
                project_uid,
                workspace_kind,
                id,
                origin_path,
                default_branch,
            ],
        )
        .map_err(|e| format!("Failed to update remote-discovered row: {e}"))?;
        Ok(())
    }

    /// Find a remote-discovered row for `(host_server_id, origin_uid)`
    /// that is SOFT-DELETED (a tombstone). Used only by the inventory
    /// reconcile's undelete-on-reappear path: when a host workspace that
    /// was previously adopted-then-closed (its row tombstoned by the
    /// close-path reconcile) shows up again in a fresh poll, we resurrect
    /// the SAME row instead of inserting a duplicate — so the cloud
    /// `server_id` (cross-device identity) survives the close/reopen
    /// round-trip and other devices don't see the workspace vanish then
    /// reappear as a brand-new row. If multiple tombstones exist, the
    /// most recent by id wins.
    pub fn find_remote_discovered_tombstone(
        &self,
        host_server_id: &str,
        origin_uid: &str,
    ) -> Option<WorkspaceSyncRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT id, server_id, workspace_id, title, host_server_id,
                        project_path, project_remote, git_branch, git_head_sha,
                        created_at, updated_at, deleted_at, dirty, origin_uid,
                        project_uid, workspace_kind, origin_path, default_branch
                 FROM workspaces_sync
                 WHERE user_id = 'local'
                   AND host_server_id = ?1
                   AND origin_uid = ?2
                   AND deleted_at IS NOT NULL
                 ORDER BY id DESC
                 LIMIT 1",
            )
            .ok()?;
        stmt.query_row(params![host_server_id, origin_uid], row_to_workspace_sync)
            .ok()
    }

    /// Resurrect a soft-deleted remote-discovered row (matched by primary
    /// `id`): clear `deleted_at`, ALSO clear any stale `workspace_id`
    /// link, refresh the mutable fields from the latest inventory, and
    /// mark `dirty=1`.
    ///
    /// Clearing `workspace_id` is essential: the tombstone may have been
    /// created by closing an *adopted* workspace, so it still points at a
    /// local id that no longer exists. Reviving that link would recreate
    /// the exact "linked row with no live workspace" orphan that produces
    /// the phantom "you already have this branch open" pull-conflict. A
    /// resurrected row must be a clean, re-pullable sibling
    /// (`workspace_id IS NULL`). Marking dirty makes the next push re-assert
    /// the row to the cloud as a PATCH on the surviving `server_id` rather
    /// than a churny DELETE-then-POST.
    pub fn undelete_remote_discovered_workspace_sync(
        &self,
        id: i64,
        title: &str,
        project_path: Option<&str>,
        project_remote: Option<&str>,
        git_branch: Option<&str>,
        project_uid: Option<&str>,
        workspace_kind: Option<&str>,
        origin_path: Option<&str>,
        default_branch: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE workspaces_sync
             SET deleted_at = NULL, workspace_id = NULL,
                 title = ?1, project_path = ?2, project_remote = ?3,
                 git_branch = ?4, project_uid = ?5, workspace_kind = ?6,
                 origin_path = ?8, default_branch = ?9,
                 updated_at = datetime('now'), dirty = 1
             WHERE id = ?7",
            params![
                title,
                project_path,
                project_remote,
                git_branch,
                project_uid,
                workspace_kind,
                id,
                origin_path,
                default_branch,
            ],
        )
        .map_err(|e| format!("Failed to undelete remote-discovered row: {e}"))?;
        Ok(())
    }

    /// List every non-deleted remote-discovered row for a host. Used
    /// by the inventory reconcile pass to compute the
    /// "disappeared from the host" set: any row in this list whose
    /// `origin_uid` is no longer in the host's current inventory must
    /// be soft-deleted so the cloud row goes away on the next push.
    pub fn list_remote_discovered_for_host(
        &self,
        host_server_id: &str,
    ) -> Vec<WorkspaceSyncRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            "SELECT id, server_id, workspace_id, title, host_server_id,
                    project_path, project_remote, git_branch, git_head_sha,
                    created_at, updated_at, deleted_at, dirty, origin_uid, project_uid, workspace_kind, origin_path, default_branch
             FROM workspaces_sync
             WHERE user_id = 'local'
               AND host_server_id = ?1
               AND origin_uid IS NOT NULL
               AND deleted_at IS NULL",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![host_server_id], row_to_workspace_sync)
            .map(|rows| rows.filter_map(|r| r.ok()).collect())
            .unwrap_or_default()
    }

    /// Soft-delete a remote-discovered row by primary `id`. Sets
    /// `deleted_at` + `dirty=1` so the next push DELETEs the cloud
    /// row. Unlike `soft_delete_workspace_sync_by_workspace_id`,
    /// this targets the row's primary key directly because
    /// remote-discovered rows have `workspace_id IS NULL`.
    pub fn soft_delete_remote_discovered_workspace_sync_by_id(
        &self,
        id: i64,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE workspaces_sync
             SET deleted_at = datetime('now'),
                 updated_at = datetime('now'),
                 dirty = 1
             WHERE id = ?1 AND deleted_at IS NULL",
            params![id],
        )
        .map_err(|e| format!("Failed to soft-delete remote-discovered row: {e}"))?;
        Ok(())
    }
}

fn row_to_workspace_sync(row: &rusqlite::Row<'_>) -> rusqlite::Result<WorkspaceSyncRecord> {
    let dirty_int: i64 = row.get(12)?;
    Ok(WorkspaceSyncRecord {
        id: row.get(0)?,
        server_id: row.get(1)?,
        workspace_id: row.get(2)?,
        title: row.get(3)?,
        host_server_id: row.get(4)?,
        project_path: row.get(5)?,
        project_remote: row.get(6)?,
        git_branch: row.get(7)?,
        git_head_sha: row.get(8)?,
        created_at: row.get(9)?,
        updated_at: row.get(10)?,
        deleted_at: row.get(11)?,
        dirty: dirty_int != 0,
        origin_uid: row.get(13)?,
        project_uid: row.get(14)?,
        workspace_kind: row.get(15)?,
        origin_path: row.get(16)?,
        default_branch: row.get(17)?,
    })
}

// ── Automations ──
//
// CRUD over the `automations` and `automation_runs` tables. Automations
// reuse the soft-delete + `dirty` flag convention from `hosts` so the
// account-sync layer can be bolted on later without a migration. Run
// rows are append-only history and are never pruned here — only the
// agent worktrees on the host are reclaimed, by the host scheduler.

/// One scheduled automation: a named prompt + agent + recurrence that
/// fires on a chosen host.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AutomationRecord {
    pub id: i64,
    pub server_id: Option<String>,
    pub name: String,
    pub prompt: String,
    pub agent: String,
    /// Complete iCalendar recurrence block (DTSTART + RRULE, RFC 5545).
    pub schedule: String,
    /// IANA timezone name, for display.
    pub timezone: String,
    /// Target host row id, or `None` when not yet assigned.
    pub host_id: Option<i64>,
    /// Local path of the project repository (valid on the machine that
    /// created the automation).
    pub project_path: Option<String>,
    /// The project's git remote URL — how a host that lacks
    /// `project_path` obtains the repo (it clones this).
    pub project_remote: Option<String>,
    pub enabled: bool,
    /// How many completed run worktrees the host keeps before pruning.
    pub retention_limit: i64,
    pub last_run_at: Option<String>,
    pub next_run_at: Option<String>,
    pub created_at: String,
    pub updated_at: String,
    pub deleted_at: Option<String>,
    pub dirty: bool,
    pub trigger_type: automation_triggers::AutomationTrigger,
    /// Public id in a webhook automation's URL. `None` for scheduled ones.
    pub webhook_id: Option<String>,
    /// Secret token in a webhook automation's URL. Never serialized, so a
    /// record that reaches a log or the wire cannot leak it.
    #[serde(skip_serializing, default)]
    pub webhook_token: Option<String>,
    /// Optional HMAC check on incoming requests.
    pub webhook_signature: Option<automation_triggers::WebhookSignature>,
    /// `secrets.id` of the signing secret, set whenever a signature is.
    pub webhook_secret_ref: Option<String>,
}

/// One fire of an automation (or a skipped fire).
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AutomationRunRecord {
    pub id: i64,
    pub automation_id: i64,
    /// `scheduled` | `running` | `succeeded` | `failed`
    /// | `skipped_offline` | `skipped_busy`.
    pub status: String,
    pub scheduled_for: String,
    pub started_at: Option<String>,
    pub finished_at: Option<String>,
    pub host_id: Option<i64>,
    pub workspace_id: Option<String>,
    /// The branch the run's worktree was created on.
    pub branch: Option<String>,
    /// URL of the pull request the run opened, if any.
    pub pr_url: Option<String>,
    pub error: Option<String>,
    pub created_at: String,
    /// What started the run: `schedule` or `webhook`.
    pub trigger_type: automation_triggers::AutomationTrigger,
}

/// Editable fields of an automation, shared by create and update.
#[derive(Debug, Clone, serde::Serialize, serde::Deserialize)]
pub struct AutomationInput {
    pub name: String,
    pub prompt: String,
    pub agent: String,
    pub schedule: String,
    pub timezone: String,
    pub host_id: Option<i64>,
    pub project_path: Option<String>,
    /// The project's git remote URL. The command layer resolves it from
    /// the chosen project; callers may leave it `None`.
    #[serde(default)]
    pub project_remote: Option<String>,
    pub retention_limit: i64,
    /// Fixed at creation. `None` on create means a scheduled automation;
    /// on update it keeps the existing trigger.
    #[serde(default)]
    pub trigger_type: Option<automation_triggers::AutomationTrigger>,
}

const AUTOMATION_COLUMNS: &str = "id, server_id, name, prompt, agent, schedule, \
     timezone, host_id, project_path, project_remote, enabled, retention_limit, \
     last_run_at, next_run_at, created_at, updated_at, deleted_at, dirty, \
     trigger_type, webhook_id, webhook_token, webhook_signature, webhook_secret_ref";

const AUTOMATION_RUN_COLUMNS: &str = "id, automation_id, status, scheduled_for, \
     started_at, finished_at, host_id, workspace_id, branch, pr_url, error, \
     created_at, trigger_type";

impl DatabaseStore {
    /// Insert a new automation. Marked `dirty` so a future sync pushes it.
    pub fn insert_automation(&self, input: &AutomationInput) -> Result<AutomationRecord, String> {
        let trigger = input.trigger_type.unwrap_or_default();
        let (webhook_id, webhook_token) = match trigger {
            automation_triggers::AutomationTrigger::Webhook => {
                let (id, token) = automation_triggers::new_webhook_credentials();
                (Some(id), Some(token))
            }
            automation_triggers::AutomationTrigger::Schedule => (None, None),
        };
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO automations
                (user_id, name, prompt, agent, schedule, timezone,
                 host_id, project_path, project_remote, retention_limit, dirty,
                 trigger_type, webhook_id, webhook_token)
             VALUES ('local', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 1, ?10, ?11, ?12)",
            params![
                input.name,
                input.prompt,
                input.agent,
                input.schedule,
                input.timezone,
                input.host_id,
                input.project_path,
                input.project_remote,
                input.retention_limit,
                trigger.as_str(),
                webhook_id,
                webhook_token,
            ],
        )
        .map_err(|e| format!("Failed to insert automation: {e}"))?;
        let id = conn.last_insert_rowid();
        conn.query_row(
            &format!("SELECT {AUTOMATION_COLUMNS} FROM automations WHERE id = ?1"),
            params![id],
            row_to_automation,
        )
        .map_err(|e| format!("Failed to re-read inserted automation: {e}"))
    }

    /// All non-deleted automations for the local user, name-sorted.
    pub fn list_automations(&self) -> Vec<AutomationRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(&format!(
            "SELECT {AUTOMATION_COLUMNS} FROM automations
             WHERE user_id = 'local' AND deleted_at IS NULL
             ORDER BY name COLLATE NOCASE ASC"
        )) {
            Ok(s) => s,
            Err(error) => {
                eprintln!("[codemux::database] list_automations prepare failed: {error}");
                return Vec::new();
            }
        };
        let rows = match stmt.query_map([], row_to_automation) {
            Ok(r) => r,
            Err(error) => {
                eprintln!("[codemux::database] list_automations query_map failed: {error}");
                return Vec::new();
            }
        };
        rows.filter_map(|r| r.ok()).collect()
    }

    /// Fetch one automation by id. `None` if it does not exist or is
    /// soft-deleted.
    pub fn get_automation(&self, id: i64) -> Option<AutomationRecord> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            &format!(
                "SELECT {AUTOMATION_COLUMNS} FROM automations
                 WHERE id = ?1 AND user_id = 'local' AND deleted_at IS NULL"
            ),
            params![id],
            row_to_automation,
        )
        .optional()
        .unwrap_or(None)
    }

    /// Update the editable fields of an automation. Marks it `dirty`.
    pub fn update_automation(
        &self,
        id: i64,
        input: &AutomationInput,
    ) -> Result<AutomationRecord, String> {
        let conn = self.conn.lock().unwrap();
        let affected = conn
            .execute(
                "UPDATE automations
                 SET name = ?1, prompt = ?2, agent = ?3, schedule = ?4,
                     timezone = ?5, host_id = ?6, project_path = ?7,
                     project_remote = ?8, retention_limit = ?9,
                     updated_at = datetime('now'), dirty = 1
                 WHERE id = ?10 AND user_id = 'local' AND deleted_at IS NULL",
                params![
                    input.name,
                    input.prompt,
                    input.agent,
                    input.schedule,
                    input.timezone,
                    input.host_id,
                    input.project_path,
                    input.project_remote,
                    input.retention_limit,
                    id,
                ],
            )
            .map_err(|e| format!("Failed to update automation: {e}"))?;
        if affected == 0 {
            return Err(format!("No automation with id {id}"));
        }
        conn.query_row(
            &format!("SELECT {AUTOMATION_COLUMNS} FROM automations WHERE id = ?1"),
            params![id],
            row_to_automation,
        )
        .map_err(|e| format!("Failed to re-read updated automation: {e}"))
    }

    /// Pause or resume an automation.
    pub fn set_automation_enabled(
        &self,
        id: i64,
        enabled: bool,
    ) -> Result<AutomationRecord, String> {
        let conn = self.conn.lock().unwrap();
        let affected = conn
            .execute(
                "UPDATE automations
                 SET enabled = ?1, updated_at = datetime('now'), dirty = 1
                 WHERE id = ?2 AND user_id = 'local' AND deleted_at IS NULL",
                params![enabled as i64, id],
            )
            .map_err(|e| format!("Failed to set automation enabled: {e}"))?;
        if affected == 0 {
            return Err(format!("No automation with id {id}"));
        }
        conn.query_row(
            &format!("SELECT {AUTOMATION_COLUMNS} FROM automations WHERE id = ?1"),
            params![id],
            row_to_automation,
        )
        .map_err(|e| format!("Failed to re-read automation: {e}"))
    }

    /// Record the computed next fire time. Scheduler bookkeeping — does
    /// not mark the row `dirty` or bump `updated_at`, since it is
    /// derived state, not a user edit.
    pub fn set_automation_next_run(
        &self,
        id: i64,
        next_run_at: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE automations SET next_run_at = ?1 WHERE id = ?2",
            params![next_run_at, id],
        )
        .map_err(|e| format!("Failed to set automation next_run_at: {e}"))?;
        Ok(())
    }

    /// Soft-delete an automation: stamp `deleted_at` and mark `dirty` so
    /// the tombstone syncs. Run-history rows are left intact.
    pub fn delete_automation(&self, id: i64) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let affected = conn
            .execute(
                "UPDATE automations
                 SET deleted_at = datetime('now'),
                     updated_at = datetime('now'), dirty = 1
                 WHERE id = ?1 AND user_id = 'local' AND deleted_at IS NULL",
                params![id],
            )
            .map_err(|e| format!("Failed to soft-delete automation: {e}"))?;
        if affected == 0 {
            return Err(format!("No automation with id {id}"));
        }
        Ok(())
    }

    /// Insert a run row. `scheduled_for` must already be floored to the
    /// minute by the caller; the `UNIQUE(automation_id, scheduled_for)`
    /// constraint makes a re-delivered fire idempotent — returns
    /// `Ok(None)` when a row for that minute already exists.
    pub fn record_automation_run(
        &self,
        automation_id: i64,
        status: &str,
        scheduled_for: &str,
        host_id: Option<i64>,
        workspace_id: Option<&str>,
    ) -> Result<Option<AutomationRunRecord>, String> {
        let conn = self.conn.lock().unwrap();
        let affected = conn
            .execute(
                "INSERT INTO automation_runs
                    (automation_id, status, scheduled_for, host_id, workspace_id)
                 VALUES (?1, ?2, ?3, ?4, ?5)
                 ON CONFLICT(automation_id, scheduled_for) DO NOTHING",
                params![automation_id, status, scheduled_for, host_id, workspace_id],
            )
            .map_err(|e| format!("Failed to record automation run: {e}"))?;
        if affected == 0 {
            return Ok(None);
        }
        let id = conn.last_insert_rowid();
        conn.query_row(
            &format!("SELECT {AUTOMATION_RUN_COLUMNS} FROM automation_runs WHERE id = ?1"),
            params![id],
            row_to_automation_run,
        )
        .map(Some)
        .map_err(|e| format!("Failed to re-read automation run: {e}"))
    }

    /// Mark a run as started (the agent session is now live).
    pub fn mark_automation_run_started(&self, run_id: i64) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE automation_runs
             SET status = 'running', started_at = datetime('now')
             WHERE id = ?1",
            params![run_id],
        )
        .map_err(|e| format!("Failed to mark automation run started: {e}"))?;
        Ok(())
    }

    /// Move a run to a terminal state. `workspace_id` is written only
    /// when `Some`, so a late workspace id does not clobber an earlier
    /// one.
    pub fn finish_automation_run(
        &self,
        run_id: i64,
        status: &str,
        workspace_id: Option<&str>,
        branch: Option<&str>,
        pr_url: Option<&str>,
        error: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        // `COALESCE` on workspace_id / branch / pr_url means a `None`
        // never clobbers a value an earlier write already set.
        conn.execute(
            "UPDATE automation_runs
             SET status = ?1,
                 finished_at = datetime('now'),
                 workspace_id = COALESCE(?2, workspace_id),
                 branch = COALESCE(?3, branch),
                 pr_url = COALESCE(?4, pr_url),
                 error = ?5
             WHERE id = ?6",
            params![status, workspace_id, branch, pr_url, error, run_id],
        )
        .map_err(|e| format!("Failed to finish automation run: {e}"))?;
        Ok(())
    }

    /// Recent runs for an automation, newest fire first.
    pub fn list_automation_runs(&self, automation_id: i64, limit: u32) -> Vec<AutomationRunRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(&format!(
            "SELECT {AUTOMATION_RUN_COLUMNS} FROM automation_runs
             WHERE automation_id = ?1
             ORDER BY scheduled_for DESC LIMIT ?2"
        )) {
            Ok(s) => s,
            Err(error) => {
                eprintln!("[codemux::database] list_automation_runs prepare failed: {error}");
                return Vec::new();
            }
        };
        let rows = match stmt.query_map(params![automation_id, limit], row_to_automation_run) {
            Ok(r) => r,
            Err(error) => {
                eprintln!("[codemux::database] list_automation_runs query_map failed: {error}");
                return Vec::new();
            }
        };
        rows.filter_map(|r| r.ok()).collect()
    }

    /// Fail runs left in a non-terminal state by a crash or quit.
    ///
    /// A run is stale when it is still `scheduled` or `running` and its
    /// `started_at` (or `created_at`, for a run that never started) is
    /// older than `older_than`. Returns the number of rows reconciled.
    ///
    /// Both sides are wrapped in `datetime()`: `started_at` / `created_at`
    /// are stored in SQLite's `'YYYY-MM-DD HH:MM:SS'` form while callers
    /// pass an RFC 3339 ceiling — a raw string `<` would compare the
    /// space against the `T` and mis-judge same-day runs. `datetime()`
    /// normalises both formats before comparing.
    pub fn reconcile_stale_runs(&self, older_than: &str) -> usize {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE automation_runs
             SET status = 'failed',
                 finished_at = datetime('now'),
                 error = 'Run did not complete — process or app exited'
             WHERE status IN ('scheduled', 'running')
               AND datetime(COALESCE(started_at, created_at)) < datetime(?1)",
            params![older_than],
        )
        .unwrap_or(0)
    }

    // ── Automation account-sync helpers ──
    //
    // These mirror the `hosts` sync surface so `automations_sync` can
    // be a near-copy of `hosts_sync`. Only the `automations` registry
    // syncs; `automation_runs` are per-device history.

    /// Every automation row for the local user, including soft-deleted
    /// tombstones — the sync layer needs the tombstones to push.
    pub fn list_automations_for_sync(&self) -> Vec<AutomationRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(&format!(
            "SELECT {AUTOMATION_COLUMNS} FROM automations WHERE user_id = 'local'"
        )) {
            Ok(s) => s,
            Err(error) => {
                eprintln!("[codemux::database] list_automations_for_sync prepare failed: {error}");
                return Vec::new();
            }
        };
        let rows = match stmt.query_map([], row_to_automation) {
            Ok(r) => r,
            Err(error) => {
                eprintln!("[codemux::database] list_automations_for_sync query failed: {error}");
                return Vec::new();
            }
        };
        rows.filter_map(|r| r.ok()).collect()
    }

    /// Automation rows with unpushed changes (`dirty = 1`).
    pub fn list_dirty_automations(&self) -> Vec<AutomationRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(&format!(
            "SELECT {AUTOMATION_COLUMNS} FROM automations
             WHERE user_id = 'local' AND dirty = 1"
        )) {
            Ok(s) => s,
            Err(error) => {
                eprintln!("[codemux::database] list_dirty_automations prepare failed: {error}");
                return Vec::new();
            }
        };
        let rows = match stmt.query_map([], row_to_automation) {
            Ok(r) => r,
            Err(error) => {
                eprintln!("[codemux::database] list_dirty_automations query failed: {error}");
                return Vec::new();
            }
        };
        rows.filter_map(|r| r.ok()).collect()
    }

    /// Clear dirty only if the linked row still matches the acknowledged write.
    pub(crate) fn mark_automation_pushed(&self, pushed: &AutomationRecord) -> Result<(), String> {
        self.finish_automation_push(pushed, false)
    }

    /// Accept a confirmed server deletion if the PATCH snapshot still matches.
    pub(crate) fn mark_automation_missing(&self, pushed: &AutomationRecord) -> Result<(), String> {
        self.finish_automation_push(pushed, true)
    }

    fn finish_automation_push(
        &self,
        pushed: &AutomationRecord,
        missing: bool,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE automations SET dirty = 0,
                 deleted_at = CASE WHEN ?1 THEN datetime('now') ELSE deleted_at END,
                 updated_at = CASE WHEN ?1 THEN datetime('now') ELSE updated_at END
             WHERE id = ?2 AND server_id = ?3
               AND name IS ?4 AND prompt IS ?5 AND agent IS ?6
               AND schedule IS ?7 AND timezone IS ?8 AND host_id IS ?9
               AND project_path IS ?10 AND project_remote IS ?11 AND enabled IS ?12
               AND retention_limit IS ?13 AND deleted_at IS ?14",
            params![
                missing,
                pushed.id,
                pushed.server_id,
                pushed.name,
                pushed.prompt,
                pushed.agent,
                pushed.schedule,
                pushed.timezone,
                pushed.host_id,
                pushed.project_path,
                pushed.project_remote,
                pushed.enabled as i64,
                pushed.retention_limit,
                pushed.deleted_at,
            ],
        )
        .map_err(|e| format!("Failed to acknowledge automation: {e}"))?;
        Ok(())
    }

    /// Clear dirty and optionally stamp the server ID.
    pub fn mark_automation_synced(&self, id: i64, server_id: Option<&str>) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        if let Some(sid) = server_id {
            conn.execute(
                "UPDATE automations SET dirty = 0, server_id = ?1 WHERE id = ?2",
                params![sid, id],
            )
        } else {
            conn.execute(
                "UPDATE automations SET dirty = 0 WHERE id = ?1",
                params![id],
            )
        }
        .map_err(|e| format!("Failed to mark automation synced: {e}"))?;
        Ok(())
    }

    /// Upsert a row received from the server, matched by `server_id`.
    /// Writes clean rows.
    /// `next_run_at` / `last_run_at` are derived per-device and are not
    /// carried over the wire, so a server upsert leaves them untouched.
    ///
    /// A local row with unpushed changes (`dirty = 1`) is left alone:
    /// the server copy predates the user's edit, pause or delete, and
    /// the next push sends it.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_automation_from_server(
        &self,
        server_id: &str,
        name: &str,
        prompt: &str,
        agent: &str,
        schedule: &str,
        timezone: &str,
        host_id: Option<i64>,
        project_path: Option<&str>,
        project_remote: Option<&str>,
        enabled: bool,
        retention_limit: i64,
        created_at: &str,
        updated_at: &str,
        deleted_at: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let updated = conn
            .execute(
                "UPDATE automations
                 SET name = ?1, prompt = ?2, agent = ?3, schedule = ?4,
                     timezone = ?5, host_id = ?6, project_path = ?7,
                     project_remote = ?8, enabled = ?9, retention_limit = ?10,
                     created_at = ?11, updated_at = ?12, deleted_at = ?13,
                     dirty = 0
                 WHERE user_id = 'local' AND server_id = ?14 AND dirty = 0",
                params![
                    name,
                    prompt,
                    agent,
                    schedule,
                    timezone,
                    host_id,
                    project_path,
                    project_remote,
                    enabled as i64,
                    retention_limit,
                    created_at,
                    updated_at,
                    deleted_at,
                    server_id,
                ],
            )
            .map_err(|e| format!("Failed to update automation from server: {e}"))?;
        if updated == 0 {
            // A dirty match was intentionally left alone.
            let exists: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM automations WHERE user_id = 'local' AND server_id = ?1)",
                    params![server_id],
                    |row| row.get(0),
                )
                .map_err(|e| format!("Failed to look up automation from server: {e}"))?;
            if exists {
                return Ok(());
            }

            conn.execute(
                "INSERT INTO automations
                    (user_id, server_id, name, prompt, agent, schedule,
                     timezone, host_id, project_path, project_remote,
                     enabled, retention_limit, created_at, updated_at,
                     deleted_at, dirty)
                 VALUES ('local', ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10,
                         ?11, ?12, ?13, ?14, 0)",
                params![
                    server_id,
                    name,
                    prompt,
                    agent,
                    schedule,
                    timezone,
                    host_id,
                    project_path,
                    project_remote,
                    enabled as i64,
                    retention_limit,
                    created_at,
                    updated_at,
                    deleted_at,
                ],
            )
            .map_err(|e| format!("Failed to insert automation from server: {e}"))?;
        }
        Ok(())
    }

    /// Hard-delete tombstones the server has confirmed removed. The
    /// `automation_runs` FK cascade clears their history rows too.
    pub fn purge_acknowledged_automation_deletes(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM automations WHERE deleted_at IS NOT NULL AND dirty = 0",
            [],
        )
        .map_err(|e| format!("Failed to purge automation tombstones: {e}"))?;
        Ok(())
    }
}

fn row_to_automation(row: &rusqlite::Row<'_>) -> rusqlite::Result<AutomationRecord> {
    let enabled_int: i64 = row.get(10)?;
    let dirty_int: i64 = row.get(17)?;
    Ok(AutomationRecord {
        id: row.get(0)?,
        server_id: row.get(1)?,
        name: row.get(2)?,
        prompt: row.get(3)?,
        agent: row.get(4)?,
        schedule: row.get(5)?,
        timezone: row.get(6)?,
        host_id: row.get(7)?,
        project_path: row.get(8)?,
        project_remote: row.get(9)?,
        enabled: enabled_int != 0,
        retention_limit: row.get(11)?,
        last_run_at: row.get(12)?,
        next_run_at: row.get(13)?,
        created_at: row.get(14)?,
        updated_at: row.get(15)?,
        deleted_at: row.get(16)?,
        dirty: dirty_int != 0,
        trigger_type: automation_triggers::AutomationTrigger::from_db(&row.get::<_, String>(18)?),
        webhook_id: row.get(19)?,
        webhook_token: row.get(20)?,
        webhook_signature: automation_triggers::signature_from_db(row.get(21)?),
        webhook_secret_ref: row.get(22)?,
    })
}

fn row_to_automation_run(row: &rusqlite::Row<'_>) -> rusqlite::Result<AutomationRunRecord> {
    Ok(AutomationRunRecord {
        id: row.get(0)?,
        automation_id: row.get(1)?,
        status: row.get(2)?,
        scheduled_for: row.get(3)?,
        started_at: row.get(4)?,
        finished_at: row.get(5)?,
        host_id: row.get(6)?,
        workspace_id: row.get(7)?,
        branch: row.get(8)?,
        pr_url: row.get(9)?,
        error: row.get(10)?,
        created_at: row.get(11)?,
        trigger_type: automation_triggers::AutomationTrigger::from_db(&row.get::<_, String>(12)?),
    })
}

// ── Agent Usage Ledger ──
//
// Append-only accounting behind Settings → Usage. See the
// `agent_usage_ledger` DDL in `create_schema` for why it has no foreign
// key to `agent_chat_sessions`.

/// One row of the usage ledger, as read back for aggregation.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct UsageLedgerRow {
    /// Unix milliseconds.
    pub created_at: i64,
    pub thread_id: String,
    pub workspace_id: Option<String>,
    pub provider: String,
    pub model: Option<String>,
    pub subagent: bool,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    /// Informational subset of `output_tokens` — excluded from
    /// [`total_tokens`](Self::total_tokens) by design.
    #[serde(default)]
    pub reasoning_tokens: i64,
    pub cost_usd: Option<f64>,
    /// `"provider"` | `"table"` | `None`.
    #[serde(default)]
    pub cost_source: Option<String>,
    /// `"provider_history"` for rebuildable imported rows, or `"live"` for
    /// exact provider bills that have no separate local-history importer.
    #[serde(default)]
    pub source: String,
    /// The extra provider account that produced the row; `None` is the
    /// CLI's own sign-in (see `crate::provider_accounts`).
    #[serde(default)]
    pub account_id: Option<String>,
}

/// One normalized provider-history record ready for the materialized cache.
#[derive(Debug, Clone)]
pub struct ProviderUsageCacheRow {
    pub import_key: String,
    pub created_at: i64,
    pub thread_id: String,
    pub provider: String,
    pub model: Option<String>,
    pub subagent: bool,
    pub input_tokens: i64,
    pub output_tokens: i64,
    pub cache_read_tokens: i64,
    pub cache_write_tokens: i64,
    pub reasoning_tokens: i64,
    pub cost_usd: Option<f64>,
    pub cost_source: Option<String>,
    /// The provider account whose history produced the row (`None` for the
    /// CLI's own sign-in). Set on insert only, so the first history to
    /// produce a row keeps it.
    pub account_id: Option<String>,
}

const UPSERT_PROVIDER_USAGE_SQL: &str =
    "INSERT INTO agent_usage_ledger (
         created_at, thread_id, workspace_id, provider, model, subagent,
         input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
         reasoning_tokens, cost_usd, cost_source, source, import_key, account_id
     ) VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'provider_history', ?13, ?14)
     ON CONFLICT(import_key) WHERE import_key IS NOT NULL DO UPDATE SET
         created_at = excluded.created_at,
         thread_id = excluded.thread_id,
         provider = excluded.provider,
         model = COALESCE(excluded.model, agent_usage_ledger.model),
         subagent = MAX(agent_usage_ledger.subagent, excluded.subagent),
         input_tokens = MAX(agent_usage_ledger.input_tokens, excluded.input_tokens),
         output_tokens = MAX(agent_usage_ledger.output_tokens, excluded.output_tokens),
         cache_read_tokens = MAX(agent_usage_ledger.cache_read_tokens, excluded.cache_read_tokens),
         cache_write_tokens = MAX(agent_usage_ledger.cache_write_tokens, excluded.cache_write_tokens),
         reasoning_tokens = MAX(agent_usage_ledger.reasoning_tokens, excluded.reasoning_tokens),
         cost_usd = CASE
             WHEN excluded.cost_source = 'provider' THEN excluded.cost_usd
             WHEN agent_usage_ledger.cost_source = 'provider' THEN agent_usage_ledger.cost_usd
             WHEN agent_usage_ledger.cost_usd IS NULL THEN excluded.cost_usd
             WHEN excluded.cost_usd IS NULL THEN agent_usage_ledger.cost_usd
             ELSE MAX(agent_usage_ledger.cost_usd, excluded.cost_usd)
         END,
         cost_source = CASE
             WHEN excluded.cost_source = 'provider' THEN excluded.cost_source
             WHEN agent_usage_ledger.cost_source = 'provider' THEN agent_usage_ledger.cost_source
             ELSE COALESCE(excluded.cost_source, agent_usage_ledger.cost_source)
         END,
         source = excluded.source
     WHERE agent_usage_ledger.created_at IS NOT excluded.created_at
        OR agent_usage_ledger.thread_id IS NOT excluded.thread_id
        OR agent_usage_ledger.provider IS NOT excluded.provider
        OR agent_usage_ledger.model IS NOT excluded.model
        OR agent_usage_ledger.subagent IS NOT excluded.subagent
        OR agent_usage_ledger.input_tokens IS NOT excluded.input_tokens
        OR agent_usage_ledger.output_tokens IS NOT excluded.output_tokens
        OR agent_usage_ledger.cache_read_tokens IS NOT excluded.cache_read_tokens
        OR agent_usage_ledger.cache_write_tokens IS NOT excluded.cache_write_tokens
        OR agent_usage_ledger.reasoning_tokens IS NOT excluded.reasoning_tokens
        OR agent_usage_ledger.cost_usd IS NOT excluded.cost_usd
        OR agent_usage_ledger.cost_source IS NOT excluded.cost_source
        OR agent_usage_ledger.source IS NOT excluded.source";

impl UsageLedgerRow {
    /// All four token buckets summed. Sound because the buckets are
    /// non-overlapping by construction in the provider-history importers.
    ///
    /// `reasoning_tokens` is deliberately NOT added: it is a subset of
    /// `output_tokens` and counting it would double-bill.
    pub fn total_tokens(&self) -> i64 {
        self.input_tokens + self.output_tokens + self.cache_read_tokens + self.cache_write_tokens
    }

    /// Observed input — every token that entered the prompt, cached or
    /// not. The denominator for "cached input is N% of input".
    pub fn observed_input(&self) -> i64 {
        self.input_tokens + self.cache_read_tokens + self.cache_write_tokens
    }
}

impl DatabaseStore {
    /// Insert a synthetic usage row for aggregation tests.
    ///
    /// `created_at` is supplied by the caller rather than defaulted in
    /// SQL so tests can write rows at chosen timestamps and exercise the
    /// bucketing without waiting for wall-clock time to pass.
    #[cfg(test)]
    #[allow(clippy::too_many_arguments)]
    pub fn insert_usage_row(
        &self,
        created_at: i64,
        thread_id: &str,
        workspace_id: Option<&str>,
        provider: &str,
        model: Option<&str>,
        subagent: bool,
        input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        reasoning_tokens: i64,
        cost_usd: Option<f64>,
        cost_source: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO agent_usage_ledger (
                 created_at, thread_id, workspace_id, provider, model, subagent,
                 input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                 reasoning_tokens, cost_usd, cost_source
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13)",
            params![
                created_at,
                thread_id,
                workspace_id,
                provider,
                model,
                subagent as i64,
                input_tokens,
                output_tokens,
                cache_read_tokens,
                cache_write_tokens,
                reasoning_tokens,
                cost_usd,
                cost_source,
            ],
        )
        .map_err(|e| format!("Failed to insert usage row: {e}"))?;
        Ok(())
    }

    /// Token totals for a synthetic test thread + provider.
    ///
    /// Retained only to verify that reasoning remains a subset of output and
    /// never enters the four-way total. Returns
    /// `(input, output, cache_read, cache_write, reasoning)`.
    #[cfg(test)]
    pub fn recorded_usage_totals(
        &self,
        thread_id: &str,
        provider: &str,
    ) -> Result<(i64, i64, i64, i64, i64), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT COALESCE(SUM(input_tokens), 0), COALESCE(SUM(output_tokens), 0),
                    COALESCE(SUM(cache_read_tokens), 0), COALESCE(SUM(cache_write_tokens), 0),
                    COALESCE(SUM(reasoning_tokens), 0)
             FROM agent_usage_ledger
             WHERE thread_id = ?1 AND provider = ?2 AND subagent = 0",
            params![thread_id, provider],
            |row| {
                Ok((
                    row.get(0)?,
                    row.get(1)?,
                    row.get(2)?,
                    row.get(3)?,
                    row.get(4)?,
                ))
            },
        )
        .map_err(|e| format!("Failed to sum usage rows: {e}"))
    }

    /// Materialize one provider-history record.
    ///
    /// A provider can append several snapshots for the same response while
    /// it is active. The stable `import_key` therefore upserts rather than
    /// ignoring a row forever: unchanged records are no-ops, while a growing
    /// response replaces its earlier partial snapshot. Token counters are
    /// high-water marks so an older overlapping OpenCode store cannot shrink
    /// a newer SQLite record.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_provider_usage_row(
        &self,
        import_key: &str,
        created_at: i64,
        thread_id: &str,
        provider: &str,
        model: Option<&str>,
        subagent: bool,
        input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        reasoning_tokens: i64,
        cost_usd: Option<f64>,
        cost_source: Option<&str>,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "INSERT INTO agent_usage_ledger (
                     created_at, thread_id, workspace_id, provider, model, subagent,
                     input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                     reasoning_tokens, cost_usd, cost_source, source, import_key
                 ) VALUES (?1, ?2, NULL, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, 'provider_history', ?13)
                 ON CONFLICT(import_key) WHERE import_key IS NOT NULL DO UPDATE SET
                     created_at = excluded.created_at,
                     thread_id = excluded.thread_id,
                     provider = excluded.provider,
                     model = COALESCE(excluded.model, agent_usage_ledger.model),
                     subagent = MAX(agent_usage_ledger.subagent, excluded.subagent),
                     input_tokens = MAX(agent_usage_ledger.input_tokens, excluded.input_tokens),
                     output_tokens = MAX(agent_usage_ledger.output_tokens, excluded.output_tokens),
                     cache_read_tokens = MAX(agent_usage_ledger.cache_read_tokens, excluded.cache_read_tokens),
                     cache_write_tokens = MAX(agent_usage_ledger.cache_write_tokens, excluded.cache_write_tokens),
                     reasoning_tokens = MAX(agent_usage_ledger.reasoning_tokens, excluded.reasoning_tokens),
                     cost_usd = CASE
                         WHEN excluded.cost_source = 'provider' THEN excluded.cost_usd
                         WHEN agent_usage_ledger.cost_source = 'provider' THEN agent_usage_ledger.cost_usd
                         WHEN agent_usage_ledger.cost_usd IS NULL THEN excluded.cost_usd
                         WHEN excluded.cost_usd IS NULL THEN agent_usage_ledger.cost_usd
                         ELSE MAX(agent_usage_ledger.cost_usd, excluded.cost_usd)
                     END,
                     cost_source = CASE
                         WHEN excluded.cost_source = 'provider' THEN excluded.cost_source
                         WHEN agent_usage_ledger.cost_source = 'provider' THEN agent_usage_ledger.cost_source
                         ELSE COALESCE(excluded.cost_source, agent_usage_ledger.cost_source)
                     END,
                     source = excluded.source
                 WHERE agent_usage_ledger.created_at IS NOT excluded.created_at
                    OR agent_usage_ledger.thread_id IS NOT excluded.thread_id
                    OR agent_usage_ledger.provider IS NOT excluded.provider
                    OR agent_usage_ledger.model IS NOT excluded.model
                    OR agent_usage_ledger.subagent IS NOT excluded.subagent
                    OR agent_usage_ledger.input_tokens IS NOT excluded.input_tokens
                    OR agent_usage_ledger.output_tokens IS NOT excluded.output_tokens
                    OR agent_usage_ledger.cache_read_tokens IS NOT excluded.cache_read_tokens
                    OR agent_usage_ledger.cache_write_tokens IS NOT excluded.cache_write_tokens
                    OR agent_usage_ledger.reasoning_tokens IS NOT excluded.reasoning_tokens
                    OR agent_usage_ledger.cost_usd IS NOT excluded.cost_usd
                    OR agent_usage_ledger.cost_source IS NOT excluded.cost_source
                    OR agent_usage_ledger.source IS NOT excluded.source",
                params![
                    created_at,
                    thread_id,
                    provider,
                    model,
                    subagent as i64,
                    input_tokens,
                    output_tokens,
                    cache_read_tokens,
                    cache_write_tokens,
                    reasoning_tokens,
                    cost_usd,
                    cost_source,
                    import_key,
                ],
            )
            .map_err(|e| format!("Failed to upsert provider usage row: {e}"))?;
        Ok(changed > 0)
    }

    /// Persist one exact Grok ACP turn bill.
    ///
    /// Grok does not expose a separate local history source for the usage
    /// importer, so its authoritative `PromptResponse._meta.usage` must enter
    /// the ledger at runtime. `import_key` is derived from the durable Codemux
    /// thread id plus its unique turn id; replaying the same terminal event is
    /// therefore an upsert, never a second charge. No table-price fallback is
    /// performed here: an absent provider cost remains unknown.
    #[allow(clippy::too_many_arguments)]
    pub fn upsert_grok_live_usage_row(
        &self,
        import_key: &str,
        created_at: i64,
        thread_id: &str,
        model: Option<&str>,
        subagent: bool,
        input_tokens: i64,
        output_tokens: i64,
        cache_read_tokens: i64,
        cache_write_tokens: i64,
        reasoning_tokens: i64,
        cost_usd: Option<f64>,
        cost_source: Option<&str>,
    ) -> Result<bool, String> {
        // A cost label without a cost would claim precision the provider did
        // not supply. Keep the two nullable fields coupled at the sink too.
        let cost_source = cost_usd.and(cost_source);
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let changed = conn
            .execute(
                "INSERT INTO agent_usage_ledger (
                     created_at, thread_id, workspace_id, provider, model, subagent,
                     input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                     reasoning_tokens, cost_usd, cost_source, source, import_key
                 ) VALUES (
                     ?1, ?2,
                     (SELECT workspace_id FROM agent_chat_sessions WHERE thread_id = ?2),
                     'grok', ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, 'live', ?12
                 )
                 ON CONFLICT(import_key) WHERE import_key IS NOT NULL DO UPDATE SET
                     created_at = MIN(agent_usage_ledger.created_at, excluded.created_at),
                     workspace_id = COALESCE(agent_usage_ledger.workspace_id, excluded.workspace_id),
                     model = COALESCE(excluded.model, agent_usage_ledger.model),
                     subagent = MAX(agent_usage_ledger.subagent, excluded.subagent),
                     input_tokens = MAX(agent_usage_ledger.input_tokens, excluded.input_tokens),
                     output_tokens = MAX(agent_usage_ledger.output_tokens, excluded.output_tokens),
                     cache_read_tokens = MAX(agent_usage_ledger.cache_read_tokens, excluded.cache_read_tokens),
                     cache_write_tokens = MAX(agent_usage_ledger.cache_write_tokens, excluded.cache_write_tokens),
                     reasoning_tokens = MAX(agent_usage_ledger.reasoning_tokens, excluded.reasoning_tokens),
                     cost_usd = CASE
                         WHEN excluded.cost_source = 'provider' THEN excluded.cost_usd
                         WHEN agent_usage_ledger.cost_source = 'provider' THEN agent_usage_ledger.cost_usd
                         ELSE COALESCE(excluded.cost_usd, agent_usage_ledger.cost_usd)
                     END,
                     cost_source = CASE
                         WHEN excluded.cost_source = 'provider' THEN excluded.cost_source
                         WHEN agent_usage_ledger.cost_source = 'provider' THEN agent_usage_ledger.cost_source
                         ELSE COALESCE(excluded.cost_source, agent_usage_ledger.cost_source)
                     END,
                     source = 'live'",
                params![
                    created_at,
                    thread_id,
                    model,
                    subagent as i64,
                    input_tokens,
                    output_tokens,
                    cache_read_tokens,
                    cache_write_tokens,
                    reasoning_tokens,
                    cost_usd,
                    cost_source,
                    import_key,
                ],
            )
            .map_err(|e| format!("Failed to upsert Grok live usage row: {e}"))?;
        Ok(changed > 0)
    }

    /// Materialize many provider records in one transaction. The first scan
    /// can contain tens of thousands of OpenCode messages, so one fsync per
    /// row would make an otherwise read-only history scan unreasonably slow.
    pub fn upsert_provider_usage_rows(
        &self,
        rows: &[ProviderUsageCacheRow],
    ) -> Result<usize, String> {
        if rows.is_empty() {
            return Ok(0);
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let mut changed = 0;
        {
            let mut stmt = tx
                .prepare_cached(UPSERT_PROVIDER_USAGE_SQL)
                .map_err(|e| format!("Failed to prepare provider usage upsert: {e}"))?;
            for row in rows {
                changed += stmt
                    .execute(params![
                        row.created_at,
                        row.thread_id,
                        row.provider,
                        row.model,
                        row.subagent as i64,
                        row.input_tokens,
                        row.output_tokens,
                        row.cache_read_tokens,
                        row.cache_write_tokens,
                        row.reasoning_tokens,
                        row.cost_usd,
                        row.cost_source,
                        row.import_key,
                        row.account_id,
                    ])
                    .map_err(|e| format!("Failed to upsert provider usage row: {e}"))?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(changed)
    }

    /// How much of `path` a previous scan already consumed, if any.
    /// Returns `(mtime_ms, size_bytes, consumed_bytes)`.
    pub fn usage_import_state(&self, path: &str) -> Result<Option<(i64, i64, i64)>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.query_row(
            "SELECT mtime_ms, size_bytes, consumed_bytes FROM usage_import_state WHERE path = ?1",
            params![path],
            |row| Ok((row.get(0)?, row.get(1)?, row.get(2)?)),
        )
        .optional()
        .map_err(|e| format!("Failed to read import state: {e}"))
    }

    /// Record how far `path` has now been consumed.
    pub fn set_usage_import_state(
        &self,
        path: &str,
        mtime_ms: i64,
        size_bytes: i64,
        consumed_bytes: i64,
        scanned_at: i64,
    ) -> Result<(), String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO usage_import_state (path, mtime_ms, size_bytes, consumed_bytes, scanned_at)
             VALUES (?1, ?2, ?3, ?4, ?5)
             ON CONFLICT(path) DO UPDATE SET
                 mtime_ms = ?2, size_bytes = ?3, consumed_bytes = ?4, scanned_at = ?5",
            params![path, mtime_ms, size_bytes, consumed_bytes, scanned_at],
        )
        .map_err(|e| format!("Failed to write import state: {e}"))?;
        Ok(())
    }

    /// Record signatures for a completed provider-history batch.
    pub fn set_usage_import_states(
        &self,
        states: &[(String, i64, i64)],
        scanned_at: i64,
    ) -> Result<(), String> {
        if states.is_empty() {
            return Ok(());
        }
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut stmt = tx
                .prepare_cached(
                    "INSERT INTO usage_import_state
                         (path, mtime_ms, size_bytes, consumed_bytes, scanned_at)
                     VALUES (?1, ?2, ?3, ?3, ?4)
                     ON CONFLICT(path) DO UPDATE SET
                         mtime_ms = ?2, size_bytes = ?3,
                         consumed_bytes = ?3, scanned_at = ?4",
                )
                .map_err(|e| format!("Failed to prepare import-state upsert: {e}"))?;
            for (path, mtime_ms, size_bytes) in states {
                stmt.execute(params![path, mtime_ms, size_bytes, scanned_at])
                    .map_err(|e| format!("Failed to write import state: {e}"))?;
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
        Ok(())
    }

    /// Drop the rebuildable usage cache and its source signatures.
    /// Provider history remains authoritative, so the next scan can rebuild
    /// every imported row after a parser or pricing change. Exact Grok live
    /// rows have no second history source and must survive that rebuild. Other
    /// legacy live rows are removed because their providers *do* have history
    /// importers and retaining them would double-count Codemux-launched work.
    /// Rows of a removed provider account survive for the same reason as
    /// Grok's: their history was deleted with the account.
    pub fn reset_usage_history(&self) -> Result<usize, String> {
        let mut conn = self.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let removed = tx
            .execute(
                // A removed provider account's history is gone with its
                // folder, so its rows cannot be rebuilt and are kept.
                "DELETE FROM agent_usage_ledger
                 WHERE (provider != 'grok' OR source != 'live')
                   AND (account_id IS NULL
                        OR account_id IN (SELECT id FROM provider_accounts))",
                [],
            )
            .map_err(|e| format!("Failed to clear usage cache: {e}"))?;
        tx.execute("DELETE FROM usage_import_state", [])
            .map_err(|e| format!("Failed to clear import state: {e}"))?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(removed)
    }

    /// Every ledger row at or after `since_ms`, oldest first.
    ///
    /// The range filter and ordering are pushed into SQL (that is what
    /// `idx_agent_usage_ledger_created` exists for); the grouping into
    /// buckets / providers / models is done in Rust. Splitting it that
    /// way keeps the aggregation a pure function over a `Vec` — the
    /// dashboard needs the same rows sliced three different ways, and
    /// three GROUP BY round-trips would have to agree with each other by
    /// hand.
    pub fn usage_rows_since(&self, since_ms: i64) -> Result<Vec<UsageLedgerRow>, String> {
        let conn = self.conn.lock().map_err(|e| e.to_string())?;
        let mut stmt = conn
            .prepare(
                "SELECT created_at, thread_id, workspace_id, provider, model, subagent,
                        input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                        reasoning_tokens, cost_usd, cost_source, source, account_id
                 FROM agent_usage_ledger
                 WHERE created_at >= ?1
                 ORDER BY created_at ASC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map(params![since_ms], |row| {
                Ok(UsageLedgerRow {
                    created_at: row.get(0)?,
                    thread_id: row.get(1)?,
                    workspace_id: row.get(2)?,
                    provider: row.get(3)?,
                    model: row.get(4)?,
                    subagent: row.get::<_, i64>(5)? != 0,
                    input_tokens: row.get(6)?,
                    output_tokens: row.get(7)?,
                    cache_read_tokens: row.get(8)?,
                    cache_write_tokens: row.get(9)?,
                    reasoning_tokens: row.get(10)?,
                    cost_usd: row.get(11)?,
                    cost_source: row.get(12)?,
                    source: row.get(13)?,
                    account_id: row.get(14)?,
                })
            })
            .map_err(|e| e.to_string())?
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| e.to_string())?;
        Ok(rows)
    }
}

// ── Agent Chat Sessions ──
//
// Persistence for the chat-history dropdown. One row per thread the
// user has ever opened in a given workspace/cwd. Rows are cheap
// (text-only, ~200 bytes each) so we never prune automatically — the
// user deletes explicitly from the dropdown.

impl DatabaseStore {
    /// Insert or refresh a session row. Called from
    /// `agent_chat_start_session`: on a brand-new chat we INSERT, on a
    /// silent restart (same thread_id after migrate) the ON CONFLICT
    /// bumps `last_active_at` and preserves `sdk_session_id`/`title`.
    /// A provider handoff keeps the human-facing title but atomically
    /// clears `sdk_session_id`: provider-native resume cursors cannot be
    /// passed between adapters.
    pub fn upsert_agent_chat_session(
        &self,
        thread_id: &str,
        workspace_id: &str,
        cwd: Option<&str>,
        provider: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        // A turn mode belongs to the provider that ran the turn; another one
        // starting on this thread must not replay it.
        conn.execute(
            "DELETE FROM agent_chat_turn_modes
             WHERE thread_id = ?1 AND EXISTS (
                 SELECT 1 FROM agent_chat_sessions WHERE thread_id = ?1 AND provider != ?2
             )",
            params![thread_id, provider],
        )
        .map_err(|e| format!("Failed to clear turn mode: {e}"))?;
        conn.execute(
            "INSERT INTO agent_chat_sessions
                 (thread_id, workspace_id, cwd, provider, created_at, last_active_at)
             VALUES (?1, ?2, ?3, ?4, datetime('now'), datetime('now'))
             ON CONFLICT(thread_id) DO UPDATE SET
                 workspace_id = ?2,
                 cwd = ?3,
                 sdk_session_id = CASE
                     WHEN agent_chat_sessions.provider != ?4 THEN NULL
                     ELSE agent_chat_sessions.sdk_session_id
                 END,
                 codex_tool_catalog_key = CASE
                     WHEN agent_chat_sessions.provider != ?4 THEN NULL
                     ELSE agent_chat_sessions.codex_tool_catalog_key
                 END,
                 provider = ?4,
                 last_active_at = datetime('now')",
            params![thread_id, workspace_id, cwd, provider],
        )
        .map_err(|e| format!("Failed to upsert agent_chat_session: {e}"))?;
        Ok(())
    }

    /// Copy metadata (title, sdk_session_id, created_at) from an old
    /// thread id to a new one. Used on silent restart so the session
    /// keeps its history-dropdown identity after
    /// `migrateThreadId`. The caller is expected to `upsert` the new
    /// row first; this just carries forward the human-facing fields.
    pub fn migrate_agent_chat_session(
        &self,
        old_thread_id: &str,
        new_thread_id: &str,
    ) -> Result<(), String> {
        if old_thread_id == new_thread_id {
            return Ok(());
        }
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE agent_chat_sessions SET
                 title = COALESCE(
                     (SELECT title FROM agent_chat_sessions WHERE thread_id = ?1),
                     title
                 ),
                 sdk_session_id = COALESCE(
                     (SELECT sdk_session_id FROM agent_chat_sessions WHERE thread_id = ?1),
                     sdk_session_id
                 ),
                 codex_tool_catalog_key = CASE
                     WHEN (SELECT sdk_session_id FROM agent_chat_sessions WHERE thread_id = ?1) IS NOT NULL THEN
                         (SELECT codex_tool_catalog_key FROM agent_chat_sessions WHERE thread_id = ?1)
                     ELSE codex_tool_catalog_key END,
                 created_at = COALESCE(
                     (SELECT created_at FROM agent_chat_sessions WHERE thread_id = ?1),
                     created_at
                 ),
                 model = COALESCE(
                     (SELECT model FROM agent_chat_sessions WHERE thread_id = ?1),
                     model
                 ),
                 effort = COALESCE(
                     (SELECT effort FROM agent_chat_sessions WHERE thread_id = ?1),
                     effort
                 ),
                 context_window = COALESCE(
                     (SELECT context_window FROM agent_chat_sessions WHERE thread_id = ?1),
                     context_window
                 ),
                 permission_mode = COALESCE(
                     (SELECT permission_mode FROM agent_chat_sessions WHERE thread_id = ?1),
                     permission_mode
                 ),
                 service_tier = COALESCE(
                     (SELECT COALESCE(service_tier,
                         CASE WHEN fast_mode IS NOT NULL
                              THEN CASE WHEN fast_mode = 1 THEN 'fast' ELSE 'default' END END)
                      FROM agent_chat_sessions WHERE thread_id = ?1),
                     service_tier
                 ),
                 fast_mode = COALESCE(
                     (SELECT fast_mode FROM agent_chat_sessions WHERE thread_id = ?1),
                     fast_mode
                 )
             WHERE thread_id = ?2",
            params![old_thread_id, new_thread_id],
        )
        .map_err(|e| format!("Failed to migrate agent_chat_session: {e}"))?;
        // Move persisted messages over BEFORE dropping the source row,
        // otherwise ON DELETE CASCADE would wipe the transcript history
        // we just promised to carry forward.
        conn.execute(
            "UPDATE agent_chat_messages SET thread_id = ?2 WHERE thread_id = ?1",
            params![old_thread_id, new_thread_id],
        )
        .map_err(|e| format!("Failed to migrate agent_chat_messages: {e}"))?;
        turn_diffs::move_to_thread(&conn, "thread_id = ?1", params![old_thread_id, new_thread_id])?;
        queued_turns::move_to_thread(&conn, "thread_id = ?1", params![old_thread_id, new_thread_id])?;
        conn.execute(
            "DELETE FROM agent_chat_sessions WHERE thread_id = ?1",
            params![old_thread_id],
        )
        .map_err(|e| format!("Failed to drop migrated source row: {e}"))?;
        Ok(())
    }

    /// Record a provider-native session id without a Codex catalog binding.
    /// Legacy Codex ids saved through this path safely start a fresh thread.
    pub fn set_agent_chat_sdk_session_id(
        &self,
        thread_id: &str,
        sdk_session_id: &str,
    ) -> Result<(), String> {
        self.set_agent_chat_native_cursor(thread_id, sdk_session_id, None)
    }

    /// Persist the native id and its Codex tool-catalog binding together.
    /// A provider change or a new id without a binding clears the old key.
    pub fn set_agent_chat_native_cursor(
        &self,
        thread_id: &str,
        sdk_session_id: &str,
        codex_tool_catalog_key: Option<&str>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE agent_chat_sessions
                 SET sdk_session_id = ?2,
                     codex_tool_catalog_key = CASE WHEN provider = 'codex' THEN ?3 ELSE NULL END,
                     last_active_at = datetime('now')
                 WHERE thread_id = ?1",
            params![thread_id, sdk_session_id, codex_tool_catalog_key],
        )
        .map_err(|e| format!("Failed to set sdk_session_id: {e}"))?;
        Ok(())
    }

    /// Clear the persisted SDK session UUID for a thread. Called when the
    /// sidecar reports it could not resume the stored session (its on-disk
    /// conversation JSONL was gone) and rebuilt a fresh query — the dead
    /// id must never be handed back as a `resume` cursor again. The row
    /// itself survives (the visible transcript still hydrates from it); it
    /// just drops out of the history dropdown until a new `sdk-session-id`
    /// repopulates the column.
    pub fn clear_agent_chat_sdk_session_id(&self, thread_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE agent_chat_sessions
                 SET sdk_session_id = NULL, codex_tool_catalog_key = NULL
                 WHERE thread_id = ?1",
            params![thread_id],
        )
        .map_err(|e| format!("Failed to clear sdk_session_id: {e}"))?;
        Ok(())
    }

    /// Overwrite the per-thread chat configuration, honouring the
    /// tri-state of each [`AgentChatSessionConfig`] field:
    ///
    /// - `None` (outer) — the column is omitted from the UPDATE (left
    ///   untouched).
    /// - `Some(None)` — the column is set to `NULL` (explicit clear).
    /// - `Some(Some(v))` — the column is set to `v`.
    ///
    /// The SET clause is built dynamically so an explicit clear can
    /// actually write `NULL`; a static `COALESCE(?, col)` could only
    /// ever leave-or-set and would silently drop a clear (that bug let a
    /// model-incompatible effort/context survive a restart). Called at
    /// session start with the `StartSessionInput` selection and again
    /// from the `agent_chat_update_session_config` command every time
    /// the user changes a picker — DB-only, no live-session requirement,
    /// so the value survives a restart even if it was never applied to a
    /// live SDK session.
    ///
    /// A no-op when no field is supplied, and when no row exists for
    /// `thread_id` (the UPDATE matches zero rows); callers persist the
    /// session row first.
    pub fn update_agent_chat_session_config(
        &self,
        thread_id: &str,
        config: &AgentChatSessionConfig,
    ) -> Result<(), String> {
        use rusqlite::types::Value;
        // Turn a tri-state field into a NULL-able bind value, or `None`
        // when the caller left the field absent (so it's skipped).
        fn bind(field: &Option<Option<String>>) -> Option<Value> {
            field.as_ref().map(|inner| match inner {
                Some(s) => Value::Text(s.clone()),
                None => Value::Null,
            })
        }
        fn bind_bool(field: Option<bool>) -> Option<Value> {
            field.map(|value| Value::Integer(i64::from(value)))
        }
        // Legacy clients still write the boolean. Convert it unless a native
        // tier was supplied, and keep the old column coherent for those clients.
        let tier = config.service_tier.clone().or_else(|| {
            config
                .fast_mode
                .map(|fast| if fast { "fast" } else { "default" }.into())
        });
        let columns = [
            ("service_tier", tier.clone().map(Value::Text)),
            ("model", bind(&config.model)),
            ("effort", bind(&config.effort)),
            ("context_window", bind(&config.context_window)),
            ("permission_mode", bind(&config.permission_mode)),
            (
                "fast_mode",
                bind_bool(tier.as_deref().map(legacy_fast_mode)),
            ),
        ];
        let mut set_clauses: Vec<String> = Vec::new();
        let mut binds: Vec<Value> = Vec::new();
        for (name, value) in columns {
            if let Some(value) = value {
                binds.push(value);
                set_clauses.push(format!("{name} = ?{}", binds.len()));
            }
        }
        if set_clauses.is_empty() {
            // Nothing to write — every field was left untouched.
            return Ok(());
        }
        binds.push(Value::Text(thread_id.to_string()));
        let sql = format!(
            "UPDATE agent_chat_sessions SET {} WHERE thread_id = ?{}",
            set_clauses.join(", "),
            binds.len(),
        );
        let conn = self.conn.lock().unwrap();
        conn.execute(&sql, rusqlite::params_from_iter(binds))
            .map_err(|e| format!("Failed to update agent_chat_session config: {e}"))?;
        Ok(())
    }

    /// Set (or replace) the dropdown title for a session. Called
    /// once from the first-turn auto-title path and again any time
    /// the user renames the session from the dropdown.
    pub fn set_agent_chat_title(&self, thread_id: &str, title: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE agent_chat_sessions
                 SET title = ?2, last_active_at = datetime('now')
                 WHERE thread_id = ?1",
            params![thread_id, title],
        )
        .map_err(|e| format!("Failed to set title: {e}"))?;
        Ok(())
    }

    /// Returns the current title for a session, or None if the
    /// session is absent / has no title yet. Used by the auto-title
    /// path to check "should I generate a title from this turn".
    pub fn get_agent_chat_title(&self, thread_id: &str) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT title FROM agent_chat_sessions WHERE thread_id = ?1",
            params![thread_id],
            |row| row.get::<_, Option<String>>(0),
        )
        .ok()
        .flatten()
    }

    /// Bump `last_active_at` so an active session floats to the top
    /// of the dropdown. Called on every user turn.
    pub fn touch_agent_chat_session(&self, thread_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE agent_chat_sessions
                 SET last_active_at = datetime('now')
                 WHERE thread_id = ?1",
            params![thread_id],
        )
        .map_err(|e| format!("Failed to touch session: {e}"))?;
        Ok(())
    }

    /// List sessions for the dropdown, ordered by recency. Scoped to
    /// a single workspace. When `cwd` is Some the list is further
    /// filtered to sessions opened from that exact directory so the
    /// dropdown matches the pane the user is looking at.
    pub fn list_agent_chat_sessions(
        &self,
        workspace_id: &str,
        cwd: Option<&str>,
        limit: u32,
    ) -> Vec<AgentChatSessionRecord> {
        let conn = self.conn.lock().unwrap();
        let map_row = |row: &rusqlite::Row<'_>| {
            Ok(AgentChatSessionRecord {
                imported_from: row.get(13)?,
                thread_id: row.get(0)?,
                sdk_session_id: row.get(1)?,
                workspace_id: row.get(2)?,
                cwd: row.get(3)?,
                provider: row.get(4)?,
                title: row.get(5)?,
                created_at: row.get(6)?,
                last_active_at: row.get(7)?,
                model: row.get(8)?,
                effort: row.get(9)?,
                context_window: row.get(10)?,
                permission_mode: row.get(11)?,
                fast_mode: row.get::<_, Option<i64>>(12)?.unwrap_or(0) != 0,
                service_tier: row.get(14)?,
                codex_tool_catalog_key: row.get(15)?,
            })
        };
        // Only surface rows that actually have an sdk_session_id —
        // without one the Claude SDK cannot resume the conversation
        // so offering them in the dropdown leads to a dead-end toast.
        // Rows are created with null sdk_session_id and get the UUID
        // once `ResumeCursorUpdated` fires (after the first SDK
        // message), so this filter cleanly hides transient rows from
        // silent restarts that never got interacted with.
        if let Some(cwd) = cwd {
            let mut stmt = match conn.prepare(
                "SELECT thread_id, sdk_session_id, workspace_id, cwd, provider, title, created_at, last_active_at, model, effort, context_window, permission_mode, fast_mode, (SELECT i.provider FROM agent_chat_local_imports i WHERE i.thread_id=agent_chat_sessions.thread_id), COALESCE(service_tier, CASE WHEN fast_mode = 1 THEN 'fast' ELSE 'default' END), codex_tool_catalog_key
                 FROM agent_chat_sessions
                 WHERE workspace_id = ?1 AND cwd = ?2 AND (sdk_session_id IS NOT NULL OR EXISTS(SELECT 1 FROM agent_chat_local_imports i WHERE i.thread_id=agent_chat_sessions.thread_id))
                 ORDER BY last_active_at DESC LIMIT ?3",
            ) {
                Ok(s) => s,
                Err(_) => return Vec::new(),
            };
            stmt.query_map(params![workspace_id, cwd, limit], map_row)
                .map(|iter| iter.filter_map(|r| r.ok()).collect())
                .unwrap_or_default()
        } else {
            let mut stmt = match conn.prepare(
                "SELECT thread_id, sdk_session_id, workspace_id, cwd, provider, title, created_at, last_active_at, model, effort, context_window, permission_mode, fast_mode, (SELECT i.provider FROM agent_chat_local_imports i WHERE i.thread_id=agent_chat_sessions.thread_id), COALESCE(service_tier, CASE WHEN fast_mode = 1 THEN 'fast' ELSE 'default' END), codex_tool_catalog_key
                 FROM agent_chat_sessions
                 WHERE workspace_id = ?1 AND (sdk_session_id IS NOT NULL OR EXISTS(SELECT 1 FROM agent_chat_local_imports i WHERE i.thread_id=agent_chat_sessions.thread_id))
                 ORDER BY last_active_at DESC LIMIT ?2",
            ) {
                Ok(s) => s,
                Err(_) => return Vec::new(),
            };
            stmt.query_map(params![workspace_id, limit], map_row)
                .map(|iter| iter.filter_map(|r| r.ok()).collect())
                .unwrap_or_default()
        }
    }

    /// List conversations that can be attached through `@session:`.
    ///
    /// The workspace boundary is enforced in SQL, the current thread is
    /// omitted to prevent self-referential prompts, and conversations in the
    /// current checkout sort ahead of other worktrees in the same workspace.
    /// A correlated lookup supplies the latest visible user/assistant prose as
    /// a compact picker preview without hydrating full event transcripts.
    pub fn list_agent_chat_session_mentions(
        &self,
        workspace_id: &str,
        current_cwd: Option<&str>,
        exclude_thread_id: Option<&str>,
        limit: u32,
    ) -> Result<Vec<AgentChatSessionMention>, String> {
        let conn = self.conn.lock().unwrap();
        let limit = limit.clamp(1, 50);
        let mut stmt = conn
            .prepare(
                "SELECT
                     s.thread_id,
                     s.workspace_id,
                     s.cwd,
                     s.provider,
                     s.title,
                     s.last_active_at,
                     COALESCE((
                         SELECT f.content
                         FROM agent_chat_search f
                         JOIN agent_chat_messages m ON m.id = f.rowid
                         WHERE f.thread_id = s.thread_id
                         ORDER BY m.id DESC
                         LIMIT 1
                     ), ''),
                     (SELECT COUNT(*)
                      FROM agent_chat_search f
                      WHERE f.thread_id = s.thread_id)
                 FROM agent_chat_sessions s
                 WHERE s.workspace_id = ?1
                   AND (?3 IS NULL OR s.thread_id <> ?3)
                   AND EXISTS (
                       SELECT 1 FROM agent_chat_search f
                       WHERE f.thread_id = s.thread_id
                   )
                 ORDER BY
                     CASE WHEN ?2 IS NOT NULL AND s.cwd = ?2 THEN 0 ELSE 1 END,
                     s.last_active_at DESC
                 LIMIT ?4",
            )
            .map_err(|e| format!("Failed to prepare session mention list: {e}"))?;
        let rows = stmt
            .query_map(
                params![workspace_id, current_cwd, exclude_thread_id, limit],
                |row| {
                    Ok(AgentChatSessionMention {
                        thread_id: row.get(0)?,
                        workspace_id: row.get(1)?,
                        cwd: row.get(2)?,
                        provider: row.get(3)?,
                        title: row.get(4)?,
                        last_active_at: row.get(5)?,
                        preview: row.get(6)?,
                        message_count: row.get::<_, i64>(7)?.max(0) as u32,
                    })
                },
            )
            .map_err(|e| format!("Failed to list session mentions: {e}"))?;

        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to read session mention: {e}"))
    }

    /// Return the human-visible conversation stream for one thread. Callers
    /// must independently validate the session's workspace before using this
    /// method; the command surface does that before materialising a handoff.
    pub fn list_agent_chat_visible_messages(
        &self,
        thread_id: &str,
    ) -> Result<Vec<AgentChatVisibleMessage>, String> {
        self.list_agent_chat_visible_messages_before(thread_id, None)
    }

    pub(crate) fn list_agent_chat_visible_messages_before(
        &self,
        thread_id: &str,
        before: Option<i64>,
    ) -> Result<Vec<AgentChatVisibleMessage>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT f.role, f.content
                 FROM agent_chat_search f
                 JOIN agent_chat_messages m ON m.id = f.rowid
                 WHERE f.thread_id = ?1 AND (?2 IS NULL OR m.id < ?2)
                 ORDER BY m.id ASC",
            )
            .map_err(|e| format!("Failed to prepare visible session messages: {e}"))?;
        let rows = stmt
            .query_map(params![thread_id, before], |row| {
                Ok(AgentChatVisibleMessage {
                    role: row.get(0)?,
                    content: row.get(1)?,
                })
            })
            .map_err(|e| format!("Failed to list visible session messages: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to read visible session message: {e}"))
    }

    /// Durable revision for the safe-visible transcript. The FTS row id is
    /// the backing `agent_chat_messages.id`, so it advances exactly when the
    /// summary input advances and is stable across app restarts.
    pub fn agent_chat_visible_revision(&self, thread_id: &str) -> Result<i64, String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT COALESCE(MAX(rowid), 0) FROM agent_chat_search WHERE thread_id = ?1",
            params![thread_id],
            |row| row.get(0),
        )
        .map_err(|e| format!("Failed to read conversation revision: {e}"))
    }

    pub fn get_agent_chat_handoff_summary(
        &self,
        thread_id: &str,
    ) -> Result<Option<AgentChatHandoffSummaryCache>, String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT revision_message_id, summarizer_provider, summarizer_model,
                    summarizer_effort, prompt_version, summary, generated_at
             FROM agent_chat_handoff_summaries WHERE thread_id = ?1",
            params![thread_id],
            |row| {
                Ok(AgentChatHandoffSummaryCache {
                    revision_message_id: row.get(0)?,
                    summarizer_provider: row.get(1)?,
                    summarizer_model: row.get(2)?,
                    summarizer_effort: row.get(3)?,
                    prompt_version: row.get::<_, i64>(4)?.max(0) as u32,
                    summary: row.get(5)?,
                    generated_at: row.get(6)?,
                })
            },
        )
        .optional()
        .map_err(|e| format!("Failed to read handoff summary cache: {e}"))
    }

    pub fn put_agent_chat_handoff_summary(
        &self,
        thread_id: &str,
        revision_message_id: i64,
        summarizer_provider: &str,
        summarizer_model: &str,
        summarizer_effort: Option<&str>,
        prompt_version: u32,
        summary: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO agent_chat_handoff_summaries
                 (thread_id, revision_message_id, summarizer_provider,
                  summarizer_model, summarizer_effort, prompt_version, summary,
                  generated_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now'))
             ON CONFLICT(thread_id) DO UPDATE SET
                 revision_message_id = excluded.revision_message_id,
                 summarizer_provider = excluded.summarizer_provider,
                 summarizer_model = excluded.summarizer_model,
                 summarizer_effort = excluded.summarizer_effort,
                 prompt_version = excluded.prompt_version,
                 summary = excluded.summary,
                 generated_at = datetime('now')",
            params![
                thread_id,
                revision_message_id,
                summarizer_provider,
                summarizer_model,
                summarizer_effort,
                prompt_version,
                summary,
            ],
        )
        .map_err(|e| format!("Failed to cache handoff summary: {e}"))?;
        Ok(())
    }

    /// Read the complete safe-visible conversation in bounded pages. Cursor
    /// is the last message id already seen; `None` starts at the beginning.
    pub fn read_agent_chat_history_page(
        &self,
        workspace_id: &str,
        thread_id: &str,
        after_message_id: Option<i64>,
        limit: u32,
    ) -> Result<AgentChatHistoryPage, String> {
        let record = self
            .get_agent_chat_session(thread_id)
            .ok_or_else(|| "conversation_not_found".to_string())?;
        if record.workspace_id != workspace_id {
            return Err("conversation_outside_workspace".to_string());
        }

        let limit = limit.clamp(1, 100) as usize;
        let cursor = after_message_id.unwrap_or(0).max(0);
        let conn = self.conn.lock().unwrap();
        let total_visible_messages: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_chat_search WHERE thread_id = ?1",
                params![thread_id],
                |row| row.get(0),
            )
            .map_err(|e| format!("Failed to count visible conversation messages: {e}"))?;
        let mut stmt = conn
            .prepare(
                "SELECT f.rowid, f.role, f.content, m.created_at
                 FROM agent_chat_search f
                 JOIN agent_chat_messages m ON m.id = f.rowid
                 WHERE f.thread_id = ?1 AND f.rowid > ?2
                 ORDER BY f.rowid ASC
                 LIMIT ?3",
            )
            .map_err(|e| format!("Failed to prepare conversation page: {e}"))?;
        let rows = stmt
            .query_map(params![thread_id, cursor, (limit + 1) as i64], |row| {
                Ok(AgentChatHistoryMessage {
                    message_id: row.get(0)?,
                    role: row.get(1)?,
                    content: row.get(2)?,
                    created_at: row.get(3)?,
                })
            })
            .map_err(|e| format!("Failed to read conversation page: {e}"))?;
        let mut messages = rows
            .collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to decode conversation page: {e}"))?;
        let has_more = messages.len() > limit;
        if has_more {
            messages.truncate(limit);
        }
        let next_cursor = has_more
            .then(|| messages.last().map(|message| message.message_id))
            .flatten();
        Ok(AgentChatHistoryPage {
            conversation_id: thread_id.to_string(),
            title: record.title,
            provider: record.provider,
            messages,
            next_cursor,
            total_visible_messages: total_visible_messages.max(0) as u32,
        })
    }

    pub fn search_agent_chat_history(
        &self,
        workspace_id: &str,
        thread_id: &str,
        query: &str,
        limit: u32,
    ) -> Result<Vec<AgentChatHistorySearchHit>, String> {
        let record = self
            .get_agent_chat_session(thread_id)
            .ok_or_else(|| "conversation_not_found".to_string())?;
        if record.workspace_id != workspace_id {
            return Err("conversation_outside_workspace".to_string());
        }
        let Some(fts_query) = conversation_fts_query(query) else {
            return Ok(Vec::new());
        };
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn
            .prepare(
                "SELECT agent_chat_search.rowid, agent_chat_search.role,
                        snippet(agent_chat_search, 0, '', '', ' … ', 24),
                        m.created_at
                 FROM agent_chat_search
                 JOIN agent_chat_messages m ON m.id = agent_chat_search.rowid
                 WHERE agent_chat_search MATCH ?1
                   AND agent_chat_search.thread_id = ?2
                 ORDER BY bm25(agent_chat_search), agent_chat_search.rowid DESC
                 LIMIT ?3",
            )
            .map_err(|e| format!("Failed to prepare conversation search: {e}"))?;
        let rows = stmt
            .query_map(params![fts_query, thread_id, limit.clamp(1, 50)], |row| {
                Ok(AgentChatHistorySearchHit {
                    message_id: row.get(0)?,
                    role: row.get(1)?,
                    snippet: row.get(2)?,
                    created_at: row.get(3)?,
                })
            })
            .map_err(|e| format!("Failed to search conversation: {e}"))?;
        rows.collect::<Result<Vec<_>, _>>()
            .map_err(|e| format!("Failed to decode conversation search: {e}"))
    }

    /// Search persisted conversation titles and human-visible transcript
    /// prose inside the supplied workspace scope. FTS prefix matching keeps
    /// partial words useful while the command palette is still being typed.
    pub fn search_agent_chat(
        &self,
        query: &str,
        workspace_ids: &[String],
        limit: u32,
    ) -> Result<Vec<AgentChatSearchResult>, String> {
        let query = query.trim();
        if query.is_empty() || workspace_ids.is_empty() {
            return Ok(Vec::new());
        }

        let limit = limit.clamp(1, 50);
        let placeholders = std::iter::repeat("?")
            .take(workspace_ids.len())
            .collect::<Vec<_>>()
            .join(", ");
        let conn = self.conn.lock().unwrap();
        let mut results = Vec::new();

        // Titles are few and short, so a case-insensitive substring scan is
        // more natural than token-prefix FTS and gives one row per session.
        let title_sql = format!(
            "SELECT thread_id, workspace_id, cwd, provider, title, last_active_at
             FROM agent_chat_sessions
             WHERE workspace_id IN ({placeholders})
               AND instr(lower(COALESCE(title, '')), lower(?)) > 0
             ORDER BY last_active_at DESC
             LIMIT {limit}"
        );
        let mut title_params: Vec<Value> = workspace_ids.iter().cloned().map(Value::Text).collect();
        title_params.push(Value::Text(query.to_string()));
        let mut title_stmt = conn
            .prepare(&title_sql)
            .map_err(|e| format!("Failed to prepare agent chat title search: {e}"))?;
        let title_rows = title_stmt
            .query_map(params_from_iter(title_params), |row| {
                let title: Option<String> = row.get(4)?;
                Ok(AgentChatSearchResult {
                    message_id: None,
                    thread_id: row.get(0)?,
                    workspace_id: row.get(1)?,
                    cwd: row.get(2)?,
                    provider: row.get(3)?,
                    session_title: title.clone(),
                    role: "title".to_string(),
                    turn_id: None,
                    snippet: title.unwrap_or_default(),
                    created_at: row.get(5)?,
                })
            })
            .map_err(|e| format!("Failed to search agent chat titles: {e}"))?;
        for row in title_rows {
            results.push(row.map_err(|e| format!("Failed to read agent chat title hit: {e}"))?);
        }

        if results.len() >= limit as usize {
            results.truncate(limit as usize);
            return Ok(results);
        }

        let Some(fts_query) = conversation_fts_query(query) else {
            return Ok(results);
        };
        let title_threads: HashSet<String> = results
            .iter()
            .map(|result| result.thread_id.clone())
            .collect();
        let content_fetch_limit = limit.saturating_mul(2);
        let content_sql = format!(
            "SELECT
                 m.id,
                 s.thread_id,
                 s.workspace_id,
                 s.cwd,
                 s.provider,
                 s.title,
                 agent_chat_search.role,
                 agent_chat_search.turn_id,
                 snippet(agent_chat_search, 0, '', '', ' … ', 18),
                 m.created_at
             FROM agent_chat_search
             JOIN agent_chat_messages m ON m.id = agent_chat_search.rowid
             JOIN agent_chat_sessions s ON s.thread_id = m.thread_id
             WHERE agent_chat_search MATCH ?
               AND s.workspace_id IN ({placeholders})
             ORDER BY bm25(agent_chat_search), m.id DESC
             LIMIT {content_fetch_limit}"
        );
        let mut content_params = vec![Value::Text(fts_query)];
        content_params.extend(workspace_ids.iter().cloned().map(Value::Text));
        let mut content_stmt = conn
            .prepare(&content_sql)
            .map_err(|e| format!("Failed to prepare agent chat content search: {e}"))?;
        let content_rows = content_stmt
            .query_map(params_from_iter(content_params), |row| {
                Ok(AgentChatSearchResult {
                    message_id: Some(row.get(0)?),
                    thread_id: row.get(1)?,
                    workspace_id: row.get(2)?,
                    cwd: row.get(3)?,
                    provider: row.get(4)?,
                    session_title: row.get(5)?,
                    role: row.get(6)?,
                    turn_id: row.get(7)?,
                    snippet: row.get(8)?,
                    created_at: row.get(9)?,
                })
            })
            .map_err(|e| format!("Failed to search agent chat content: {e}"))?;
        for row in content_rows {
            let row = row.map_err(|e| format!("Failed to read agent chat content hit: {e}"))?;
            // A title match is already a better representation of the same
            // thread, so do not spend a result slot repeating it.
            if title_threads.contains(&row.thread_id) {
                continue;
            }
            results.push(row);
            if results.len() == limit as usize {
                break;
            }
        }

        Ok(results)
    }

    /// De-duplicate sessions that share an `sdk_session_id`. When the
    /// user resumes a past chat we start a NEW provider session with
    /// a new `thread_id`, but its SDK session id matches an existing
    /// row's. Without cleanup the dropdown would eventually show
    /// duplicate entries for the same logical conversation. This
    /// collapses all rows sharing an `sdk_session_id` into the most
    /// recent one, carrying forward the best title / earliest
    /// created_at.
    pub fn collapse_duplicate_agent_chat_sessions(
        &self,
        sdk_session_id: &str,
    ) -> Result<AgentChatSessionCleanup, String> {
        self.collapse_agent_chat_sessions(sdk_session_id, None)
    }

    /// `(thread_id, provider)` of every chat on native session `sdk_session_id`.
    pub fn agent_chat_threads_for_sdk_session(&self, sdk_session_id: &str) -> Vec<(String, String)> {
        let conn = self.conn.lock().unwrap();
        let Ok(mut statement) = conn.prepare(
            "SELECT thread_id, provider FROM agent_chat_sessions WHERE sdk_session_id = ?1",
        ) else {
            return Vec::new();
        };
        statement
            .query_map(params![sdk_session_id], |row| Ok((row.get(0)?, row.get(1)?)))
            .and_then(|rows| rows.collect())
            .unwrap_or_default()
    }

    /// [`Self::collapse_duplicate_agent_chat_sessions`], only if every row
    /// it would merge away is in `cleared` (checked idle by the caller);
    /// otherwise nothing changes. A row that joined the group since the
    /// caller looked is never in it.
    pub fn collapse_duplicate_agent_chat_sessions_if_cleared(
        &self,
        sdk_session_id: &str,
        cleared: &HashSet<String>,
    ) -> Result<AgentChatSessionCleanup, String> {
        self.collapse_agent_chat_sessions(sdk_session_id, Some(cleared))
    }

    fn collapse_agent_chat_sessions(
        &self,
        sdk_session_id: &str,
        cleared: Option<&HashSet<String>>,
    ) -> Result<AgentChatSessionCleanup, String> {
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn
            .transaction()
            .map_err(|e| format!("Failed to start duplicate-session merge: {e}"))?;
        // Pick the most-recently-active row as the survivor.
        let survivor: Option<String> = transaction
            .query_row(
                "SELECT thread_id FROM agent_chat_sessions
                 WHERE sdk_session_id = ?1
                 ORDER BY last_active_at DESC LIMIT 1",
                params![sdk_session_id],
                |row| row.get(0),
            )
            .ok();
        let Some(survivor) = survivor else {
            return Ok(AgentChatSessionCleanup::default());
        };
        if let Some(cleared) = cleared {
            let mut statement = transaction
                .prepare(
                    "SELECT thread_id FROM agent_chat_sessions
                     WHERE sdk_session_id = ?1 AND thread_id != ?2",
                )
                .map_err(|e| format!("Failed to read duplicate sessions: {e}"))?;
            let merged = statement
                .query_map(params![sdk_session_id, survivor], |row| row.get::<_, String>(0))
                .map_err(|e| format!("Failed to read duplicate sessions: {e}"))?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| format!("Failed to read duplicate sessions: {e}"))?;
            if merged.iter().any(|thread| !cleared.contains(thread)) {
                return Ok(AgentChatSessionCleanup::default());
            }
        }
        let cleanup = merge_agent_chat_session_rows(
            &transaction,
            "sdk_session_id = ?1",
            sdk_session_id,
            &survivor,
        )?;
        transaction
            .commit()
            .map_err(|e| format!("Failed to commit duplicate-session merge: {e}"))?;
        Ok(cleanup)
    }

    /// Merge `from` into `into`: a chat reopened from history runs under a
    /// fresh thread id, and the provider can't always tell the two apart by
    /// session id (Codex reports its id only at start, and one that never
    /// finished a turn resumes under a new id). Same merge as
    /// [`Self::collapse_duplicate_agent_chat_sessions`], with `into` as the
    /// survivor. A no-op unless both rows exist and run the same provider.
    pub fn merge_reopened_agent_chat_session(
        &self,
        from: &str,
        into: &str,
    ) -> Result<AgentChatSessionCleanup, String> {
        if from == into {
            return Ok(AgentChatSessionCleanup::default());
        }
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn
            .transaction()
            .map_err(|e| format!("Failed to start reopened-session merge: {e}"))?;
        let same_chat: bool = transaction
            .query_row(
                "SELECT COUNT(DISTINCT provider) = 1 AND COUNT(*) = 2 FROM agent_chat_sessions
                 WHERE thread_id IN (?1, ?2)",
                params![from, into],
                |row| row.get(0),
            )
            .map_err(|e| format!("Failed to read reopened-session merge: {e}"))?;
        if !same_chat {
            return Ok(AgentChatSessionCleanup::default());
        }
        let cleanup = merge_agent_chat_session_rows(
            &transaction,
            "thread_id IN (?1, ?2)",
            from,
            into,
        )?;
        transaction
            .commit()
            .map_err(|e| format!("Failed to commit reopened-session merge: {e}"))?;
        Ok(cleanup)
    }

    /// Delete a session row. Idempotent.
    pub fn delete_agent_chat_session(&self, thread_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM agent_chat_sessions WHERE thread_id = ?1",
            params![thread_id],
        )
        .map_err(|e| format!("Failed to delete session: {e}"))?;
        Ok(())
    }

    /// Fetch a single session record by thread_id.
    pub fn get_agent_chat_session(&self, thread_id: &str) -> Option<AgentChatSessionRecord> {
        agent_chat_session(&self.conn.lock().unwrap(), thread_id)
    }

    /// Whether a session row exists. Unlike `get_agent_chat_session`, a
    /// query failure is an error rather than an absent row.
    pub fn has_agent_chat_session(&self, thread_id: &str) -> Result<bool, String> {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT 1 FROM agent_chat_sessions WHERE thread_id = ?1",
                [thread_id],
                |_| Ok(()),
            )
            .optional()
            .map(|row| row.is_some())
            .map_err(|e| format!("Failed to read agent_chat_session: {e}"))
    }
}

// ── Agent Chat Messages ──
//
// Per-message persistence so the SessionSelector "Resume" path can
// rehydrate the visible transcript, not just the SDK's server-side
// context. Rows are JSON-serialized envelopes — either a canonical
// `ProviderRuntimeEvent` or a synthetic `{type: "user_message", ...}`
// record (since user messages live only on the client side and never
// pass through the provider stream). Frontend hydration replays each
// payload through the same reducer that handles live events, so the
// rebuilt transcript is byte-identical to the original render.
//
// FK to agent_chat_sessions(thread_id) ON DELETE CASCADE means an
// explicit `delete_agent_chat_session` cleanly drops history. The two
// silent-restart / collapse paths above explicitly MOVE messages onto
// the survivor row before the delete, so logical-conversation merges
// never lose history.

impl DatabaseStore {
    /// Append a single message envelope. `payload_json` must be a
    /// fully-serialized JSON string — typically the result of
    /// `serde_json::to_string(&ProviderRuntimeEvent::…)` or a synthetic
    /// `{"type":"user_message","text":"…"}` record. Best-effort: rows
    /// for an unknown thread_id (FK violation) are silently dropped
    /// rather than crashing the event-bridge loop.
    ///
    /// Returns the inserted rowid — the durable, table-wide monotonic
    /// cursor position the frontend tracks as `lastPersistedEventId` so
    /// a remount can resume with `list_agent_chat_messages_after`
    /// instead of replaying from row zero. `Ok(None)` is the swallowed
    /// FK-violation case: nothing was written, so there is no position
    /// to advance to.
    pub fn append_agent_chat_message(
        &self,
        thread_id: &str,
        payload_json: &str,
    ) -> Result<Option<i64>, String> {
        let conn = self.conn.lock().unwrap();
        match conn.execute(
            "INSERT INTO agent_chat_messages (thread_id, payload, created_at)
             VALUES (?1, ?2, strftime('%Y-%m-%d %H:%M:%f', 'now'))",
            params![thread_id, payload_json],
        ) {
            Ok(_) => Ok(Some(conn.last_insert_rowid())),
            Err(rusqlite::Error::SqliteFailure(err, _))
                if err.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY =>
            {
                // Parent session row was already deleted (rare race
                // between forward_event and delete_agent_chat_session).
                // Drop the message silently — it is exactly the
                // history the user just asked us to forget.
                Ok(None)
            }
            Err(e) => Err(format!("Failed to append agent_chat_message: {e}")),
        }
    }

    /// [`Self::append_agent_chat_message`] for an assistant reply whose
    /// linked images still need copying: the row and its copy job commit
    /// together, so no reply can name copies nothing will make.
    pub fn append_agent_chat_reply_with_image_job(
        &self,
        thread_id: &str,
        payload_json: &str,
    ) -> Result<Option<i64>, String> {
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        match tx.execute(
            "INSERT INTO agent_chat_messages (thread_id, payload, created_at)
             VALUES (?1, ?2, strftime('%Y-%m-%d %H:%M:%f', 'now'))",
            params![thread_id, payload_json],
        ) {
            Ok(_) => {}
            Err(rusqlite::Error::SqliteFailure(err, _))
                if err.extended_code == rusqlite::ffi::SQLITE_CONSTRAINT_FOREIGNKEY =>
            {
                // The session was deleted; see `append_agent_chat_message`.
                return Ok(None);
            }
            Err(e) => return Err(format!("Failed to append agent_chat_message: {e}")),
        }
        let row_id = tx.last_insert_rowid();
        tx.execute(
            "INSERT INTO agent_chat_reply_image_jobs (row_id) VALUES (?1)",
            params![row_id],
        )
        .map_err(|e| format!("Failed to queue reply image copies: {e}"))?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(Some(row_id))
    }

    /// Rows whose reply image copies have not been recorded yet, in one
    /// thread or in all of them.
    pub fn list_reply_image_jobs(&self, thread_id: Option<&str>) -> Vec<i64> {
        let conn = self.conn.lock().unwrap();
        let Ok(mut stmt) = conn.prepare(
            "SELECT job.row_id FROM agent_chat_reply_image_jobs job
             JOIN agent_chat_messages message ON message.id = job.row_id
             WHERE ?1 IS NULL OR message.thread_id = ?1
             ORDER BY job.row_id",
        ) else {
            return Vec::new();
        };
        stmt.query_map(params![thread_id], |row| row.get(0))
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    /// Whether row `id` still waits for its reply image copies.
    pub fn has_reply_image_job(&self, id: i64) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT 1 FROM agent_chat_reply_image_jobs WHERE row_id = ?1",
            params![id],
            |_| Ok(()),
        )
        .is_ok()
    }

    /// Drop `thread_id`'s pending reply image jobs, returning their rows.
    pub fn take_reply_image_jobs(&self, thread_id: &str) -> Vec<i64> {
        let rows = self.list_reply_image_jobs(Some(thread_id));
        let conn = self.conn.lock().unwrap();
        for row_id in &rows {
            let _ = conn.execute(
                "DELETE FROM agent_chat_reply_image_jobs WHERE row_id = ?1",
                params![row_id],
            );
        }
        rows
    }

    /// The stored payload of one message row, if it still exists.
    pub fn get_agent_chat_message_payload(&self, id: i64) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT payload FROM agent_chat_messages WHERE id = ?1",
            params![id],
            |row| row.get(0),
        )
        .ok()
    }

    /// Record the image copies that landed for the reply in row `id` (see
    /// `commands::reply_images`), dropping the entry when none did, and
    /// retire its copy job. `Ok(false)` means the row no longer exists, so
    /// the copies are unowned.
    pub fn finish_reply_image_job<T: serde::Serialize>(
        &self,
        id: i64,
        images: &[T],
    ) -> Result<bool, String> {
        let images = serde_json::to_string(images).map_err(|e| e.to_string())?;
        let mut conn = self.conn.lock().unwrap();
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        let changed = tx
            .execute(
                "UPDATE agent_chat_messages
                 SET payload = CASE json_array_length(?2)
                     WHEN 0 THEN json_remove(payload, '$.item.retained_images')
                     ELSE json_set(payload, '$.item.retained_images', json(?2)) END
                 WHERE id = ?1 AND json_valid(payload)",
                params![id, images],
            )
            .map_err(|e| format!("Failed to record retained reply images: {e}"))?;
        tx.execute(
            "DELETE FROM agent_chat_reply_image_jobs WHERE row_id = ?1",
            params![id],
        )
        .map_err(|e| format!("Failed to retire the reply image job: {e}"))?;
        tx.commit().map_err(|e| e.to_string())?;
        Ok(changed > 0)
    }

    /// Return every persisted message for a thread, ordered by
    /// insertion time (the autoincrement `id`). Each element is the
    /// raw JSON payload — the frontend parses and dispatches it.
    pub fn list_agent_chat_messages(&self, thread_id: &str) -> Vec<String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            "SELECT payload FROM agent_chat_messages
             WHERE thread_id = ?1
             ORDER BY id ASC",
        ) {
            Ok(s) => s,
            Err(_) => return Vec::new(),
        };
        stmt.query_map(params![thread_id], |row| row.get::<_, String>(0))
            .map(|iter| iter.filter_map(|r| r.ok()).collect())
            .unwrap_or_default()
    }

    /// Cursor read: every message for `thread_id` with `id > after_id`,
    /// ordered ascending, as `(id, payload, created_at_ms)` triples. `None` means "from
    /// the beginning" (ids start at 1, so the query uses 0).
    ///
    /// Served entirely by `idx_agent_chat_messages_thread(thread_id, id
    /// ASC)` — a warm revisit with nothing new touches only the index
    /// tail, which is the whole point of the cursor.
    ///
    /// Errors propagate rather than collapsing to an empty list: an empty
    /// read is what a warm revisit with nothing new looks like, so
    /// swallowing a failure here would leave the pane silently stale.
    pub fn list_agent_chat_messages_after(
        &self,
        thread_id: &str,
        after_id: Option<i64>,
    ) -> rusqlite::Result<Vec<(i64, String, i64)>> {
        let conn = self.conn.lock().unwrap();
        query_agent_chat_rows(&conn, thread_id, after_id.unwrap_or(0))
    }

    /// Tail read for a cold open: the newest rows of a thread, cut at a
    /// user-turn boundary so the reducer never sees a turn's second half
    /// without its first.
    ///
    /// `limit` is the MINIMUM number of rows wanted. The cut is the latest
    /// `user_message` row at or below the oldest of the last `limit` rows,
    /// and everything from that row up is returned ascending — a whole
    /// number of turns, always ending at the head. A thread with at most
    /// `limit` rows, or one with no `user_message` at or below the cut
    /// (nothing to align to), returns every row.
    ///
    /// Why a turn boundary and not a plain row count: the transcript
    /// reducer correlates rows across a turn — a `tool_result` looks up
    /// its `tool_use`, a `subagent_updated` its card — and an orphaned
    /// second half renders as `(pending)` placeholders and duplicate
    /// cards. `user_message` rows persist at dispatch time and never
    /// occur mid-turn, so they are the one safe seam.
    ///
    /// `complete` reports whether `rows` is the whole thread, so the
    /// caller knows whether older rows still have to be backfilled.
    pub fn list_agent_chat_messages_tail(
        &self,
        thread_id: &str,
        limit: i64,
    ) -> rusqlite::Result<AgentChatTail> {
        let conn = self.conn.lock().unwrap();
        let limit = limit.max(1);
        let total: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM agent_chat_messages WHERE thread_id = ?1",
                params![thread_id],
                |row| row.get(0),
            )?;
        let all_rows = |conn: &Connection| -> rusqlite::Result<AgentChatTail> {
            Ok(AgentChatTail {
                rows: query_agent_chat_rows(conn, thread_id, 0)?,
                total_rows: total,
                complete: true,
            })
        };
        if total <= limit {
            return all_rows(&conn);
        }
        // The oldest id among the newest `limit` rows.
        let cut: Option<i64> = conn
            .query_row(
                "SELECT id FROM agent_chat_messages
                 WHERE thread_id = ?1
                 ORDER BY id DESC LIMIT 1 OFFSET ?2",
                params![thread_id, limit - 1],
                |row| row.get(0),
            )
            .optional()?;
        let Some(cut) = cut else {
            return all_rows(&conn);
        };
        // Latest user turn at or below the cut. The `instr` prefilter keeps
        // the JSON parse off the thousands of tool rows the walk skips.
        let boundary: Option<i64> = conn
            .query_row(
                "SELECT id FROM agent_chat_messages
                 WHERE thread_id = ?1 AND id <= ?2
                   AND instr(payload, '\"user_message\"') > 0
                   AND json_valid(payload)
                   AND json_extract(payload, '$.type') = 'user_message'
                 ORDER BY id DESC LIMIT 1",
                params![thread_id, cut],
                |row| row.get(0),
            )
            .optional()?;
        let Some(boundary) = boundary else {
            return all_rows(&conn);
        };
        let rows = query_agent_chat_rows(&conn, thread_id, boundary - 1)?;
        let complete = rows.len() as i64 >= total;
        Ok(AgentChatTail {
            rows,
            total_rows: total,
            complete,
        })
    }

    /// Backfill page: the newest `limit` rows STRICTLY OLDER than
    /// `before_id`, ascending. Paired with [`Self::list_agent_chat_messages_tail`]:
    /// the frontend walks `before_id` down from the tail's first row until
    /// a page comes back short. Served by the same `(thread_id, id)` index
    /// as the cursor read, walked backwards.
    pub fn list_agent_chat_messages_before(
        &self,
        thread_id: &str,
        before_id: i64,
        limit: i64,
    ) -> rusqlite::Result<Vec<(i64, String, i64)>> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, payload,
                    CAST((julianday(created_at) - 2440587.5) * 86400000 AS INTEGER)
             FROM agent_chat_messages
             WHERE thread_id = ?1 AND id < ?2
             ORDER BY id DESC LIMIT ?3",
        )?;
        let mut rows: Vec<(i64, String, i64)> = stmt
            .query_map(params![thread_id, before_id, limit.max(0)], |row| {
                Ok((
                    row.get::<_, i64>(0)?,
                    row.get::<_, String>(1)?,
                    row.get::<_, i64>(2)?,
                ))
            })?
            .collect::<rusqlite::Result<_>>()?;
        rows.reverse();
        Ok(rows)
    }

    /// Highest row id currently stored for a thread, or `None` when the
    /// thread has no messages. The frontend compares this against its
    /// warm cursor: a cursor ABOVE the head means the cursor came from a
    /// different id space (a merged / deleted thread whose rows were
    /// re-homed by `collapse_duplicate_agent_chat_sessions`), so the
    /// tail read would silently return nothing forever. That case falls
    /// back to a cold hydrate.
    pub fn max_agent_chat_message_id(&self, thread_id: &str) -> Option<i64> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT MAX(id) FROM agent_chat_messages WHERE thread_id = ?1",
            params![thread_id],
            |row| row.get::<_, Option<i64>>(0),
        )
        .ok()
        .flatten()
    }

    /// Fetch one message payload by rowid, verbatim. Backs the lazy
    /// tool-result fetch: the list read may hand the frontend a stub in
    /// place of a multi-megabyte `content`, and this is how the full
    /// body is retrieved on expand.
    pub fn get_agent_chat_message(&self, row_id: i64) -> Option<String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT payload FROM agent_chat_messages WHERE id = ?1",
            params![row_id],
            |row| row.get::<_, String>(0),
        )
        .ok()
    }

    /// The owning session comes from SQLite, not the provider envelope (forks
    /// and merges may copy that envelope verbatim).
    pub fn get_agent_chat_message_with_thread(&self, row_id: i64) -> Option<(String, String)> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT thread_id, payload FROM agent_chat_messages WHERE id = ?1",
            params![row_id],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .ok()
    }

    /// Rare cache cleanup must preserve durable image references even when
    /// their original session has already merged away. Keep large tool rows
    /// out of Rust unless they carry an ownership field. The text gate avoids
    /// parsing ordinary base64 tool rows; escaped keys still take the JSON path.
    pub(crate) fn list_agent_chat_image_payloads(&self) -> Result<Vec<String>, String> {
        let conn = self.conn.lock().unwrap();
        let mut statement = conn.prepare(
            r#"SELECT payload FROM agent_chat_messages
               WHERE CASE
                 WHEN instr(payload, '"images"') = 0
                  AND instr(payload, '"retained_images"') = 0
                  AND instr(payload, '\u') = 0 THEN 0
                 ELSE json_type(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.images') IS NOT NULL
                   OR json_type(CASE WHEN json_valid(payload) THEN payload ELSE '{}' END, '$.item.retained_images') IS NOT NULL
               END"#
        ).map_err(|error| format!("Failed to list image references: {error}"))?;
        let rows = statement
            .query_map([], |row| row.get(0))
            .map_err(|error| format!("Failed to read image references: {error}"))?;
        rows.collect::<Result<Vec<String>, _>>()
            .map_err(|error| format!("Failed to read image reference: {error}"))
    }

    /// Drop every persisted message for a thread without touching the
    /// session row. Used when the user picks "New Chat" against an
    /// existing thread (we'd rather not pollute history with the
    /// prior conversation's messages once they've been explicitly
    /// abandoned). Idempotent.
    #[cfg(test)]
    pub fn delete_agent_chat_messages_for_thread(&self, thread_id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "DELETE FROM agent_chat_messages WHERE thread_id = ?1",
            params![thread_id],
        )
        .map_err(|e| format!("Failed to delete messages: {e}"))?;
        Ok(())
    }
}

// ── Agent Chat Usage-Limit Resumes ──
//
// Backing store for the usage-limit auto-resume scheduler in
// `commands::agent_chat`. The command layer owns every policy decision
// (when to arm, attempt caps); these methods are plain row operations.

/// One thread's pending (or remembered) automatic resume.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AgentChatUsageResume {
    pub thread_id: String,
    /// Lowercase provider id (`"claude"`, `"codex"`, ...).
    pub provider: String,
    /// When the scheduler fires, unix ms. `None` = not currently armed.
    pub resume_at_ms: Option<i64>,
    /// Automatic resumes already fired since the user's last own message.
    pub attempts: i64,
}

impl DatabaseStore {
    /// Arm (or re-arm / disarm with `None`) a thread's resume, keeping its
    /// attempt count. Creates the row with `attempts = 0` when absent.
    pub fn upsert_agent_chat_usage_resume(
        &self,
        thread_id: &str,
        provider: &str,
        resume_at_ms: Option<i64>,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO agent_chat_usage_resumes (thread_id, provider, resume_at_ms, attempts, updated_at)
             VALUES (?1, ?2, ?3, 0, datetime('now'))
             ON CONFLICT(thread_id) DO UPDATE SET
                 provider = ?2, resume_at_ms = ?3, updated_at = datetime('now')",
            params![thread_id, provider, resume_at_ms],
        )
        .map_err(|e| format!("Failed to arm usage resume: {e}"))?;
        Ok(())
    }

    pub fn get_agent_chat_usage_resume(&self, thread_id: &str) -> Option<AgentChatUsageResume> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT thread_id, provider, resume_at_ms, attempts
             FROM agent_chat_usage_resumes WHERE thread_id = ?1",
            params![thread_id],
            usage_resume_from_row,
        )
        .optional()
        .ok()
        .flatten()
    }

    /// Every armed row whose resume time is at or before `now_ms`, oldest
    /// first.
    pub fn list_due_agent_chat_usage_resumes(&self, now_ms: i64) -> Vec<AgentChatUsageResume> {
        let conn = self.conn.lock().unwrap();
        let Ok(mut stmt) = conn.prepare(
            "SELECT thread_id, provider, resume_at_ms, attempts
             FROM agent_chat_usage_resumes
             WHERE resume_at_ms IS NOT NULL AND resume_at_ms <= ?1
             ORDER BY resume_at_ms ASC",
        ) else {
            return Vec::new();
        };
        stmt.query_map(params![now_ms], usage_resume_from_row)
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    /// Record that an automatic resume is being dispatched: disarm and bump
    /// the attempt count in one statement. Returns `false` when the
    /// observed schedule changed (including a later reset), so the caller
    /// must not dispatch a stale snapshot.
    pub fn mark_agent_chat_usage_resume_fired(
        &self,
        expected: &AgentChatUsageResume,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().unwrap();
        let changed = conn
            .execute(
                "UPDATE agent_chat_usage_resumes
                 SET resume_at_ms = NULL, attempts = attempts + 1, updated_at = datetime('now')
                 WHERE thread_id = ?1 AND provider = ?2 AND resume_at_ms = ?3 AND attempts = ?4",
                params![
                    expected.thread_id,
                    expected.provider,
                    expected.resume_at_ms,
                    expected.attempts
                ],
            )
            .map_err(|e| format!("Failed to mark usage resume fired: {e}"))?;
        Ok(changed > 0)
    }

    /// Disarm only the schedule observed by a scheduler pass. A newer
    /// provider reset must not be cancelled by an older busy-thread check.
    pub fn disarm_agent_chat_usage_resume(
        &self,
        expected: &AgentChatUsageResume,
    ) -> Result<bool, String> {
        let conn = self.conn.lock().unwrap();
        let changed = conn.execute(
            "UPDATE agent_chat_usage_resumes SET resume_at_ms = NULL, updated_at = datetime('now')
             WHERE thread_id = ?1 AND provider = ?2 AND resume_at_ms = ?3 AND attempts = ?4",
            params![expected.thread_id, expected.provider, expected.resume_at_ms, expected.attempts],
        ).map_err(|e| format!("Failed to disarm usage resume: {e}"))?;
        Ok(changed > 0)
    }

    /// Forget a thread's resume entirely (attempts reset). Returns whether a
    /// row existed.
    pub fn delete_agent_chat_usage_resume(&self, thread_id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().unwrap();
        let changed = conn
            .execute(
                "DELETE FROM agent_chat_usage_resumes WHERE thread_id = ?1",
                params![thread_id],
            )
            .map_err(|e| format!("Failed to delete usage resume: {e}"))?;
        Ok(changed > 0)
    }

    /// The latest user prompt and whether it ran in Ask. Resume notes are
    /// excluded so repeated retries keep the original turn's tool policy.
    pub fn latest_agent_chat_user_prompt(
        &self,
        thread_id: &str,
        exclude_prefix: &str,
    ) -> Option<(String, bool)> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT COALESCE(json_extract(payload, '$.text'), ''),
                    COALESCE(json_extract(payload, '$.ask_turn'), 0)
             FROM agent_chat_messages
             WHERE thread_id = ?1
               AND instr(payload, '\"user_message\"') > 0
               AND json_valid(payload)
               AND json_extract(payload, '$.type') = 'user_message'
               AND substr(COALESCE(json_extract(payload, '$.text'), ''), 1, length(?2)) != ?2
             ORDER BY id DESC LIMIT 1",
            params![thread_id, exclude_prefix],
            |row| Ok((row.get(0)?, row.get(1)?)),
        )
        .optional()
        .ok()
        .flatten()
    }
}

fn usage_resume_from_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<AgentChatUsageResume> {
    Ok(AgentChatUsageResume {
        thread_id: row.get(0)?,
        provider: row.get(1)?,
        resume_at_ms: row.get(2)?,
        attempts: row.get(3)?,
    })
}

// ── Agent Chat Checkpoints (issue #80) ──
//
// One row per thread: the background run-start snapshot. Writes come
// from the checkpoint background task; reads from the pane header's
// restore affordance. Rows die with the session (FK CASCADE) or when
// the shadow ref is pruned (`delete_agent_chat_checkpoints_by_refs`).

impl DatabaseStore {
    /// Insert or replace the checkpoint row for a thread. A thread has
    /// at most one run-start checkpoint, so conflict = full replace.
    pub fn upsert_agent_chat_checkpoint(
        &self,
        record: &AgentChatCheckpointRecord,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO agent_chat_checkpoints
                 (thread_id, workspace_id, repo_path, ref_name,
                  snapshot_commit, head_commit, branch, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, datetime('now'))
             ON CONFLICT(thread_id) DO UPDATE SET
                 workspace_id = ?2,
                 repo_path = ?3,
                 ref_name = ?4,
                 snapshot_commit = ?5,
                 head_commit = ?6,
                 branch = ?7,
                 created_at = datetime('now')",
            params![
                record.thread_id,
                record.workspace_id,
                record.repo_path,
                record.ref_name,
                record.snapshot_commit,
                record.head_commit,
                record.branch,
            ],
        )
        .map_err(|e| format!("Failed to upsert agent_chat_checkpoint: {e}"))?;
        Ok(())
    }

    /// Fetch the checkpoint recorded for a thread, if any.
    pub fn get_agent_chat_checkpoint(&self, thread_id: &str) -> Option<AgentChatCheckpointRecord> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT thread_id, workspace_id, repo_path, ref_name,
                    snapshot_commit, head_commit, branch, created_at
             FROM agent_chat_checkpoints WHERE thread_id = ?1",
            params![thread_id],
            |row| {
                Ok(AgentChatCheckpointRecord {
                    thread_id: row.get(0)?,
                    workspace_id: row.get(1)?,
                    repo_path: row.get(2)?,
                    ref_name: row.get(3)?,
                    snapshot_commit: row.get(4)?,
                    head_commit: row.get(5)?,
                    branch: row.get(6)?,
                    created_at: row.get(7)?,
                })
            },
        )
        .optional()
        .ok()
        .flatten()
    }

    /// Drop the bookkeeping rows whose shadow refs were just pruned
    /// from a repo. `ref_name` alone is ambiguous across repos (two
    /// repos can both have `refs/codemux/checkpoints/x`), so the
    /// delete is scoped to the repo path.
    pub fn delete_agent_chat_checkpoints_by_refs(
        &self,
        repo_path: &str,
        ref_names: &[String],
    ) -> Result<(), String> {
        if ref_names.is_empty() {
            return Ok(());
        }
        let conn = self.conn.lock().unwrap();
        for ref_name in ref_names {
            conn.execute(
                "DELETE FROM agent_chat_checkpoints
                 WHERE repo_path = ?1 AND ref_name = ?2",
                params![repo_path, ref_name],
            )
            .map_err(|e| format!("Failed to delete pruned checkpoint rows: {e}"))?;
        }
        Ok(())
    }
}

// ── Agent Chat Turn Checkpoints ──

fn row_to_agent_chat_turn_checkpoint(
    row: &rusqlite::Row<'_>,
) -> rusqlite::Result<AgentChatTurnCheckpointRecord> {
    Ok(AgentChatTurnCheckpointRecord {
        thread_id: row.get(0)?,
        workspace_id: row.get(1)?,
        repo_path: row.get(2)?,
        turn_index: row.get(3)?,
        client_nonce: row.get(4)?,
        transcript_cutoff_id: row.get(5)?,
        ref_name: row.get(6)?,
        snapshot_commit: row.get(7)?,
        head_commit: row.get(8)?,
        branch: row.get(9)?,
        created_at: row.get(10)?,
    })
}

impl DatabaseStore {
    pub fn next_agent_chat_turn_checkpoint_index(&self, thread_id: &str) -> Result<i64, String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT COALESCE(MAX(turn_index), 0) + 1
             FROM agent_chat_turn_checkpoints WHERE thread_id = ?1",
            params![thread_id],
            |row| row.get(0),
        )
        .map_err(|error| format!("Failed to allocate turn checkpoint index: {error}"))
    }

    pub fn agent_chat_transcript_cutoff(&self, thread_id: &str) -> Result<i64, String> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT COALESCE(MAX(id), 0) FROM agent_chat_messages WHERE thread_id = ?1",
            params![thread_id],
            |row| row.get(0),
        )
        .map_err(|error| format!("Failed to read transcript cutoff: {error}"))
    }

    pub fn upsert_agent_chat_turn_checkpoint(
        &self,
        record: &AgentChatTurnCheckpointRecord,
    ) -> Result<AgentChatTurnCheckpointRecord, String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO agent_chat_turn_checkpoints
                 (thread_id, turn_index, workspace_id, repo_path, client_nonce,
                  transcript_cutoff_id, ref_name, snapshot_commit, head_commit,
                  branch, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, datetime('now'))
             ON CONFLICT(thread_id, turn_index) DO UPDATE SET
                 workspace_id = excluded.workspace_id,
                 repo_path = excluded.repo_path,
                 client_nonce = excluded.client_nonce,
                 transcript_cutoff_id = excluded.transcript_cutoff_id,
                 ref_name = excluded.ref_name,
                 snapshot_commit = excluded.snapshot_commit,
                 head_commit = excluded.head_commit,
                 branch = excluded.branch,
                 created_at = datetime('now')",
            params![
                record.thread_id,
                record.turn_index,
                record.workspace_id,
                record.repo_path,
                record.client_nonce,
                record.transcript_cutoff_id,
                record.ref_name,
                record.snapshot_commit,
                record.head_commit,
                record.branch,
            ],
        )
        .map_err(|error| format!("Failed to persist turn checkpoint: {error}"))?;
        conn.query_row(
            "SELECT thread_id, workspace_id, repo_path, turn_index, client_nonce,
                    transcript_cutoff_id, ref_name, snapshot_commit, head_commit,
                    branch, created_at
             FROM agent_chat_turn_checkpoints
             WHERE thread_id = ?1 AND turn_index = ?2",
            params![record.thread_id, record.turn_index],
            row_to_agent_chat_turn_checkpoint,
        )
        .map_err(|error| format!("Failed to re-read turn checkpoint: {error}"))
    }

    /// Bind a committed checkpoint to the durable user-message row that
    /// materialized its accepted turn. The row immediately before that user
    /// message is the exact transcript boundary retained by revert. Claude
    /// can stream under the host's turn ID before the user row is written, so
    /// the first such event may delimit the turn instead.
    pub fn bind_agent_chat_turn_checkpoint_transcript(
        &self,
        thread_id: &str,
        client_nonce: &str,
        user_message_id: i64,
    ) -> Result<Option<AgentChatTurnCheckpointRecord>, String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE agent_chat_turn_checkpoints
             SET transcript_cutoff_id = MIN(?3, COALESCE((
                 SELECT MIN(m.id) - 1
                 FROM agent_chat_messages AS m
                 JOIN agent_chat_messages AS c ON c.thread_id = m.thread_id
                   AND json_valid(c.payload)
                   AND json_extract(c.payload, '$.type') = 'native_user_control'
                   AND json_extract(c.payload, '$.user_message_id') = ?3 + 1
                   AND json_extract(c.payload, '$.turn_id') LIKE 'claude-turn-%'
                 WHERE m.thread_id = ?1 AND m.id > agent_chat_turn_checkpoints.transcript_cutoff_id
                   AND m.id <= ?3 AND json_valid(m.payload)
                   AND json_extract(m.payload, '$.turn_id') = json_extract(c.payload, '$.turn_id')
             ), ?3))
             WHERE thread_id = ?1 AND turn_index = (
                 SELECT MAX(turn_index) FROM agent_chat_turn_checkpoints
                 WHERE thread_id = ?1 AND client_nonce = ?2
             )",
            params![thread_id, client_nonce, user_message_id - 1],
        )
        .map_err(|error| format!("Failed to bind turn checkpoint transcript: {error}"))?;
        conn.query_row(
            "SELECT thread_id, workspace_id, repo_path, turn_index, client_nonce,
                    transcript_cutoff_id, ref_name, snapshot_commit, head_commit,
                    branch, created_at
             FROM agent_chat_turn_checkpoints
             WHERE thread_id = ?1 AND client_nonce = ?2
             ORDER BY turn_index DESC LIMIT 1",
            params![thread_id, client_nonce],
            row_to_agent_chat_turn_checkpoint,
        )
        .optional()
        .map_err(|error| format!("Failed to read bound turn checkpoint: {error}"))
    }

    pub fn list_agent_chat_turn_checkpoints(
        &self,
        thread_id: &str,
    ) -> Vec<AgentChatTurnCheckpointRecord> {
        let conn = self.conn.lock().unwrap();
        let mut statement = match conn.prepare(
            "SELECT thread_id, workspace_id, repo_path, turn_index, client_nonce,
                    transcript_cutoff_id, ref_name, snapshot_commit, head_commit,
                    branch, created_at
             FROM agent_chat_turn_checkpoints
             WHERE thread_id = ?1 ORDER BY turn_index ASC",
        ) {
            Ok(statement) => statement,
            Err(_) => return Vec::new(),
        };
        statement
            .query_map(params![thread_id], row_to_agent_chat_turn_checkpoint)
            .map(|rows| rows.filter_map(Result::ok).collect())
            .unwrap_or_default()
    }

    /// Cheap hot-path probe used when a turn is dispatched without checkpoint
    /// support. Avoid materializing as many as 500 timeline rows merely to
    /// decide whether stale refs need invalidating.
    pub fn has_agent_chat_turn_checkpoints(&self, thread_id: &str) -> bool {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT EXISTS(
                 SELECT 1 FROM agent_chat_turn_checkpoints
                 WHERE thread_id = ?1 LIMIT 1
             )",
            params![thread_id],
            |row| row.get::<_, bool>(0),
        )
        .unwrap_or(false)
    }

    /// Invalidate the entire contiguous timeline, returning refs for cleanup.
    pub fn clear_agent_chat_turn_checkpoints(
        &self,
        thread_id: &str,
    ) -> Result<Vec<(String, String)>, String> {
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn
            .transaction()
            .map_err(|error| format!("Failed to begin checkpoint invalidation: {error}"))?;
        let refs = {
            let mut statement = transaction
                .prepare(
                    "SELECT repo_path, ref_name FROM agent_chat_turn_checkpoints
                     WHERE thread_id = ?1",
                )
                .map_err(|error| format!("Failed to list invalidated refs: {error}"))?;
            let refs = statement
                .query_map(params![thread_id], |row| Ok((row.get(0)?, row.get(1)?)))
                .map_err(|error| format!("Failed to read invalidated refs: {error}"))?
                .filter_map(Result::ok)
                .collect::<Vec<_>>();
            refs
        };
        transaction
            .execute(
                "DELETE FROM agent_chat_turn_checkpoints WHERE thread_id = ?1",
                params![thread_id],
            )
            .map_err(|error| format!("Failed to invalidate turn checkpoints: {error}"))?;
        transaction
            .commit()
            .map_err(|error| format!("Failed to commit checkpoint invalidation: {error}"))?;
        Ok(refs)
    }

    /// Keep only the newest `keep` checkpoints for a thread, returning the
    /// shadow refs belonging to rows removed from the oldest edge.
    pub fn prune_agent_chat_turn_checkpoints(
        &self,
        thread_id: &str,
        keep: usize,
    ) -> Result<Vec<(String, String)>, String> {
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn
            .transaction()
            .map_err(|error| format!("Failed to begin turn checkpoint prune: {error}"))?;
        let stale = {
            let mut statement = transaction
                .prepare(
                    "SELECT turn_index, repo_path, ref_name
                     FROM agent_chat_turn_checkpoints
                     WHERE thread_id = ?1
                     ORDER BY turn_index DESC LIMIT -1 OFFSET ?2",
                )
                .map_err(|error| format!("Failed to prepare turn checkpoint prune: {error}"))?;
            let rows = statement
                .query_map(params![thread_id, keep as i64], |row| {
                    Ok((row.get::<_, i64>(0)?, row.get(1)?, row.get(2)?))
                })
                .map_err(|error| format!("Failed to list old turn checkpoints: {error}"))?
                .filter_map(Result::ok)
                .collect::<Vec<_>>();
            rows
        };
        for (turn_index, _, _) in &stale {
            transaction
                .execute(
                    "DELETE FROM agent_chat_turn_checkpoints
                     WHERE thread_id = ?1 AND turn_index = ?2",
                    params![thread_id, turn_index],
                )
                .map_err(|error| format!("Failed to prune turn checkpoint: {error}"))?;
        }
        transaction
            .commit()
            .map_err(|error| format!("Failed to commit turn checkpoint prune: {error}"))?;
        Ok(stale
            .into_iter()
            .map(|(_, repo_path, ref_name)| (repo_path, ref_name))
            .collect())
    }

    /// Atomically trim the local transcript and checkpoint timeline after the
    /// provider rollback succeeds. Returns what the caller must clean up
    /// outside SQLite (see [`AgentChatTurnRevertOutcome`]).
    pub(crate) fn finalize_agent_chat_turn_revert(
        &self,
        thread_id: &str,
        turn_index: i64,
        transcript_cutoff_id: i64,
        claude_revert: Option<ClaudeTurnRevert<'_>>,
    ) -> Result<AgentChatTurnRevertOutcome, String> {
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn
            .transaction()
            .map_err(|error| format!("Failed to begin turn revert: {error}"))?;
        let refs = {
            let mut statement = transaction
                .prepare(
                    "SELECT repo_path, ref_name FROM agent_chat_turn_checkpoints
                     WHERE thread_id = ?1 AND turn_index >= ?2
                     ORDER BY turn_index ASC",
                )
                .map_err(|error| format!("Failed to list reverted refs: {error}"))?;
            let refs = statement
                .query_map(params![thread_id, turn_index], |row| {
                    Ok((row.get(0)?, row.get(1)?))
                })
                .map_err(|error| format!("Failed to read reverted refs: {error}"))?
                .filter_map(Result::ok)
                .collect::<Vec<_>>();
            refs
        };
        // Image payloads on both sides of the cutoff: attachments, and the
        // copies kept for a reply's linked images. Restricted to rows that
        // actually carry such an array so a long transcript is never
        // materialized; the caller diffs them to find files nothing
        // references any more.
        let image_payloads = |cutoff_clause: &str| -> Result<Vec<String>, String> {
            let mut statement = transaction
                .prepare(&format!(
                    "SELECT payload FROM agent_chat_messages
                     WHERE thread_id = ?1 AND id {cutoff_clause} ?2
                       AND (payload LIKE '%\"images\":[%'
                            OR payload LIKE '%\"retained_images\":[%')"
                ))
                .map_err(|error| format!("Failed to list reverted attachments: {error}"))?;
            let payloads = statement
                .query_map(params![thread_id, transcript_cutoff_id], |row| row.get(0))
                .map_err(|error| format!("Failed to read reverted attachments: {error}"))?
                .filter_map(Result::ok)
                .collect::<Vec<String>>();
            Ok(payloads)
        };
        let removed_image_payloads = image_payloads(">")?;
        let retained_image_payloads = image_payloads("<=")?;
        if let Some(revert) = claude_revert {
            let updated = transaction
                .execute(
                    "UPDATE agent_chat_sessions SET sdk_session_id = ?3
                     WHERE thread_id = ?1 AND provider = 'claude' AND sdk_session_id = ?2",
                    params![
                        thread_id,
                        revert.original_session_id,
                        revert.session_id.map(|id| id.to_string())
                    ],
                )
                .map_err(|error| format!("Failed to update Claude's resume cursor: {error}"))?;
            if updated != 1 {
                return Err("The Claude session changed while it was being rewound.".into());
            }

            // The SDK fork assigns fresh UUIDs. Keep app turn IDs stable and
            // update only the private journal's checkpoint correspondence.
            let prompt_ids =
                serde_json::to_string(&revert.prompt_ids).map_err(|error| error.to_string())?;
            transaction
                .execute(
                    "UPDATE agent_chat_messages AS m
                     SET payload = json_set(m.payload, '$.claude_prompt_id', ids.value)
                     FROM json_each(?3) AS ids
                     WHERE m.thread_id = ?1 AND m.id <= ?2 AND json_valid(m.payload)
                       AND json_extract(m.payload, '$.type') = 'native_user_control'
                       AND json_extract(m.payload, '$.steered') = 0
                       AND ids.key = COALESCE(json_extract(m.payload, '$.claude_prompt_id'),
                           substr(json_extract(m.payload, '$.turn_id'), length('claude-turn-') + 1))",
                    params![thread_id, transcript_cutoff_id, prompt_ids],
                )
                .map_err(|error| format!("Failed to update Claude checkpoint identities: {error}"))?;
        }
        transaction
            .execute(
                "DELETE FROM agent_chat_messages WHERE thread_id = ?1 AND id > ?2",
                params![thread_id, transcript_cutoff_id],
            )
            .map_err(|error| format!("Failed to trim reverted transcript: {error}"))?;
        transaction
            .execute(
                "DELETE FROM agent_chat_turn_checkpoints
                 WHERE thread_id = ?1 AND turn_index >= ?2",
                params![thread_id, turn_index],
            )
            .map_err(|error| format!("Failed to trim reverted checkpoints: {error}"))?;
        transaction
            .commit()
            .map_err(|error| format!("Failed to commit turn revert: {error}"))?;
        Ok(AgentChatTurnRevertOutcome {
            removed_refs: refs,
            removed_image_payloads,
            retained_image_payloads,
        })
    }

    /// Resolve a checkpoint's bound user row to the UUID its prompt has in
    /// the current Claude transcript, accounting for an earlier rewind.
    pub(crate) fn claude_checkpoint_prompt_id(
        &self,
        checkpoint: &AgentChatTurnCheckpointRecord,
    ) -> Result<uuid::Uuid, String> {
        let conn = self.conn.lock().unwrap();
        let id = conn
            .query_row(
                "SELECT COALESCE(json_extract(c.payload, '$.claude_prompt_id'),
                           substr(json_extract(c.payload, '$.turn_id'), length('claude-turn-') + 1))
                 FROM agent_chat_messages AS u
                 JOIN agent_chat_messages AS c ON c.thread_id = u.thread_id AND json_valid(c.payload)
                   AND json_extract(c.payload, '$.type') = 'native_user_control'
                   AND json_extract(c.payload, '$.user_message_id') = u.id
                   AND json_extract(c.payload, '$.steered') = 0
                   AND json_extract(c.payload, '$.turn_id') LIKE 'claude-turn-%'
                 WHERE u.thread_id = ?1 AND u.id > ?2 AND json_valid(u.payload)
                   AND json_extract(u.payload, '$.type') = 'user_message'
                   AND json_extract(u.payload, '$.client_nonce') = ?3
                 ORDER BY u.id ASC LIMIT 1",
                params![
                    checkpoint.thread_id,
                    checkpoint.transcript_cutoff_id,
                    checkpoint.client_nonce
                ],
                |row| row.get::<_, String>(0),
            )
            .optional()
            .map_err(|error| format!("Failed to find the Claude checkpoint prompt: {error}"))?;
        id.and_then(|id| uuid::Uuid::parse_str(&id).ok())
            .ok_or_else(|| "That checkpoint does not identify a Claude prompt.".into())
    }

}

// ── Auth Tokens ──

const MARK_LEGACY_AUTH_TOKEN_HANDLED: &str =
    "INSERT OR IGNORE INTO legacy_auth_token_import (id) VALUES (1)";

/// Restrict the old token file before its contents are read. Older builds
/// created it with the process umask, which could expose its reversible
/// machine-ID encryption to other local users.
fn ensure_private_legacy_auth_token_file(path: &std::path::Path) -> Result<bool, String> {
    let meta = match std::fs::symlink_metadata(path) {
        Ok(meta) if meta.file_type().is_file() => meta,
        Ok(_) => return Err("Legacy auth token path is not a regular file".into()),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => return Ok(false),
        Err(error) => return Err(format!("Failed to inspect legacy auth token: {error}")),
    };

    #[cfg(unix)]
    {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let parent = path.parent().ok_or("Legacy auth token path has no parent")?;
        let dir = std::fs::symlink_metadata(parent)
            .map_err(|e| format!("Failed to inspect legacy auth token directory: {e}"))?;
        let uid = unsafe { libc::getuid() };
        if !dir.file_type().is_dir() || dir.uid() != uid || meta.uid() != uid {
            return Err("Legacy auth token is not owned by this user in a real directory".into());
        }
        std::fs::set_permissions(parent, std::fs::Permissions::from_mode(0o700))
            .map_err(|e| format!("Failed to make legacy auth token directory private: {e}"))?;
        std::fs::set_permissions(path, std::fs::Permissions::from_mode(0o600))
            .map_err(|e| format!("Failed to make legacy auth token private: {e}"))?;
    }
    #[cfg(not(unix))]
    let _ = meta;

    Ok(true)
}

impl DatabaseStore {
    /// Auth migration and sign-out must never acknowledge writes to the
    /// startup in-memory fallback while a previous file database survives.
    pub(crate) fn require_persistent_auth_storage(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        Self::require_persistent_auth_connection(&conn)
    }

    /// Refuse to acknowledge a change as saved while the backend runs on the
    /// startup in-memory fallback: it would not survive a restart. The same
    /// check as [`Self::require_persistent_auth_storage`], with a message for
    /// the person.
    pub(crate) fn require_persistent_storage(&self) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        Self::require_persistent_storage_connection(&conn)
    }

    fn require_persistent_storage_connection(conn: &Connection) -> Result<(), String> {
        Self::require_persistent_auth_connection(conn).map_err(|_| NOT_DURABLE.to_string())
    }

    fn require_persistent_auth_connection(conn: &Connection) -> Result<(), String> {
        let path: String = conn
            .query_row("PRAGMA database_list", [], |row| row.get(2))
            .map_err(|error| format!("Failed to inspect auth database storage: {error}"))?;
        if path.is_empty() {
            return Err("Auth changes cannot be saved while the database is in memory".into());
        }
        Ok(())
    }

    pub fn save_auth_token(&self, encrypted_data: &[u8]) -> Result<(), String> {
        self.replace_auth_token(encrypted_data, None)
            .map(|_| ())
    }

    /// A new sign-in revokes prior account browsers, including browsers of the
    /// same account. A previous process may have rejected the old host token
    /// while SQLite was unwritable, so preserving those rows could revive
    /// them after this new token is verified. Pairing-code sessions remain.
    pub(crate) fn save_auth_token_for_account(
        &self,
        encrypted_data: &[u8],
    ) -> Result<(), String> {
        self.replace_auth_token(encrypted_data, None)?;
        self.mark_account_auth_verified_if_current(encrypted_data);
        Ok(())
    }

    /// A successful authoritative account check may activate only the exact
    /// record it checked. A concurrent sign-out or sign-in changes that blob.
    pub(crate) fn mark_account_auth_verified_if_current(&self, expected: &[u8]) -> bool {
        let conn = self.conn.lock().unwrap();
        let current: bool = conn
            .query_row(
                "SELECT EXISTS(SELECT 1 FROM auth_tokens WHERE id = 1 AND encrypted_data = ?1)",
                params![expected],
                |row| row.get(0),
            )
            .unwrap_or(false);
        if !current || self.rejected_auth_records.lock().unwrap().contains(expected) {
            return false;
        }
        let mut verified = self.verified_account_auth_records.lock().unwrap();
        // There is only one current auth row. A successful refresh may
        // re-encrypt it to new bytes, so do not retain old ciphertexts.
        verified.clear();
        verified.insert(expected.to_vec(), Instant::now() + ACCOUNT_AUTH_VERIFICATION_TTL);
        true
    }

    #[cfg(test)]
    pub(crate) fn test_expire_account_auth_verification(&self, expected: &[u8]) {
        if let Some(deadline) = self.verified_account_auth_records.lock().unwrap().get_mut(expected) {
            *deadline = Instant::now() - Duration::from_secs(1);
        }
    }

    pub(crate) fn auth_session_revision(&self) -> Result<i64, String> {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT revision FROM auth_session_revision WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .map_err(|error| format!("Failed to load auth session revision: {error}"))
    }

    /// Install a sign-in result only if its launch revision is still current.
    pub(crate) fn save_auth_token_if_revision(
        &self,
        encrypted_data: &[u8],
        account_id: Option<&str>,
        expected_revision: i64,
    ) -> Result<bool, String> {
        let saved = self.replace_auth_token(encrypted_data, Some(expected_revision))?;
        if saved && account_id.is_some() {
            self.mark_account_auth_verified_if_current(encrypted_data);
        }
        Ok(saved)
    }

    /// [`Self::save_auth_token_if_revision`] and a settings-row write in one
    /// `IMMEDIATE` transaction: the revision check, the account-session
    /// revocation, the auth record and the setting all commit together or not
    /// at all. `Ok(false)` (nothing written) when the revision moved on.
    pub(crate) fn save_auth_token_and_setting_if_revision(
        &self,
        encrypted_data: &[u8],
        account_id: Option<&str>,
        expected_revision: i64,
        setting: (&str, &str),
    ) -> Result<bool, String> {
        {
            let mut conn = self.conn.lock().unwrap();
            let transaction = conn
                .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
                .map_err(|error| error.to_string())?;
            Self::require_persistent_storage_connection(&transaction)?;
            if !Self::advance_auth_revision(&transaction, Some(expected_revision))? {
                return Ok(false);
            }
            Self::revoke_account_sessions(&transaction, None)?;
            Self::write_auth_token(&transaction, encrypted_data)?;
            Self::write_setting(&transaction, setting.0, setting.1)?;
            transaction.commit().map_err(|error| error.to_string())?;
        }
        if account_id.is_some() {
            self.mark_account_auth_verified_if_current(encrypted_data);
        }
        Ok(true)
    }

    /// Run SQL directly, for tests that need to inject a failure.
    #[cfg(test)]
    pub(crate) fn execute_batch_for_test(&self, sql: &str) {
        self.conn.lock().unwrap().execute_batch(sql).unwrap();
    }

    fn replace_auth_token(
        &self,
        encrypted_data: &[u8],
        expected_revision: Option<i64>,
    ) -> Result<bool, String> {
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn.transaction().map_err(|error| error.to_string())?;
        if !Self::advance_auth_revision(&transaction, expected_revision)? {
            return Ok(false);
        }
        Self::revoke_account_sessions(&transaction, None)?;
        Self::write_auth_token(&transaction, encrypted_data)?;
        transaction.commit().map_err(|error| error.to_string())?;
        Ok(true)
    }

    // The single row survives sign-out, including a sign-out performed while
    // there is no token to delete. The first write obtains SQLite's writer
    // lock before comparing the revision against a pending sign-in attempt.
    fn advance_auth_revision(
        conn: &Connection,
        expected_revision: Option<i64>,
    ) -> Result<bool, String> {
        let updated = conn
            .execute(
                "UPDATE auth_session_revision SET revision = revision + 1
             WHERE id = 1 AND (?1 IS NULL OR revision = ?1)",
                params![expected_revision],
            )
            .map_err(|error| format!("Failed to advance auth session revision: {error}"))?;
        if updated == 0 && expected_revision.is_none() {
            return Err("Auth session revision is missing".into());
        }
        Ok(updated == 1)
    }

    fn write_auth_token(conn: &Connection, encrypted_data: &[u8]) -> Result<(), String> {
        conn.execute(
            "INSERT OR REPLACE INTO auth_tokens (id, encrypted_data, updated_at) VALUES (1, ?1, datetime('now'))",
            params![encrypted_data],
        )
        .map_err(|e| format!("Failed to save auth token: {e}"))?;
        conn.execute(MARK_LEGACY_AUTH_TOKEN_HANDLED, [])
            .map_err(|error| format!("Failed to mark legacy auth token handled: {error}"))?;
        Ok(())
    }

    /// Import the pre-SQLite token at most once. The marker is committed with
    /// the import, so a leftover file cannot restore a signed-out session.
    pub fn migrate_legacy_auth_token(&self, old_path: &std::path::Path) -> Result<(), String> {
        self.require_persistent_auth_storage()?;
        let legacy_exists = ensure_private_legacy_auth_token_file(old_path)?;
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn.transaction().map_err(|e| format!("Failed to migrate auth token: {e}"))?;
        let handled: bool = transaction
            .query_row("SELECT EXISTS(SELECT 1 FROM legacy_auth_token_import WHERE id = 1)", [], |row| row.get(0))
            .map_err(|e| format!("Failed to check legacy auth token migration: {e}"))?;
        if !handled {
            let token_exists: bool = transaction
                .query_row("SELECT EXISTS(SELECT 1 FROM auth_tokens WHERE id = 1)", [], |row| row.get(0))
                .map_err(|e| format!("Failed to check stored auth token: {e}"))?;
            if !token_exists && legacy_exists {
                let data = std::fs::read(old_path)
                    .map_err(|e| format!("Failed to read legacy auth token: {e}"))?;
                transaction.execute(
                    "INSERT INTO auth_tokens (id, encrypted_data, updated_at) VALUES (1, ?1, datetime('now'))",
                    params![data],
                )
                .map_err(|e| format!("Failed to import legacy auth token: {e}"))?;
            }
            transaction.execute(MARK_LEGACY_AUTH_TOKEN_HANDLED, [])
                .map_err(|e| format!("Failed to mark legacy auth token handled: {e}"))?;
        }
        transaction.commit().map_err(|e| format!("Failed to commit legacy auth token migration: {e}"))?;
        match std::fs::remove_file(old_path) {
            Ok(()) => Ok(()),
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => Ok(()),
            Err(error) => Err(format!("Failed to remove legacy auth token: {error}")),
        }
    }

    /// Persist a verification or metadata update only for the auth record
    /// observed before the operation started.
    pub(crate) fn save_auth_token_if_current(
        &self,
        expected: &[u8],
        encrypted_data: &[u8],
        account_id: Option<&str>,
    ) -> Result<bool, String> {
        let updated = self.with_current_auth(expected, None, false, |conn| {
            if let Some(account_id) = account_id {
                Self::revoke_account_sessions(conn, Some(account_id))?;
            }
            Self::write_auth_token(conn, encrypted_data)
        })?.is_some();
        if updated && account_id.is_some() {
            self.mark_account_auth_verified_if_current(encrypted_data);
        }
        Ok(updated)
    }

    fn revoke_account_sessions(conn: &Connection, except: Option<&str>) -> Result<(), String> {
        conn.execute(
            "UPDATE web_remote_sessions SET revoked = 1
             WHERE revoked = 0 AND source = 'account'
               AND (?1 IS NULL OR account_user_id IS NOT ?1)",
            params![except],
        )
        .map_err(|error| format!("Failed to revoke account browser sessions: {error}"))?;
        Ok(())
    }

    fn with_current_auth<T>(
        &self,
        expected: &[u8],
        active_account: Option<&str>,
        allow_rejected: bool,
        operation: impl FnOnce(&Connection) -> Result<T, String>,
    ) -> Result<Option<T>, String> {
        let mut conn = self.conn.lock().unwrap();
        // Reserve the write transaction before reading, even against other
        // SQLite connections in the CLI or desktop process.
        let transaction = conn
            .transaction_with_behavior(rusqlite::TransactionBehavior::Immediate)
            .map_err(|error| format!("Failed to begin auth transaction: {error}"))?;
        let matches: bool = transaction
            .query_row(
                "SELECT EXISTS (SELECT 1 FROM auth_tokens WHERE id = 1 AND encrypted_data = ?1)",
                params![expected],
                |row| row.get(0),
            )
            .map_err(|error| format!("Failed to read current auth record: {error}"))?;
        if !matches
            || (!allow_rejected
                && self.rejected_auth_records.lock().unwrap().contains(expected))
            || (active_account.is_some()
                && !self.verified_account_auth_records.lock().unwrap()
                    .get(expected)
                    .is_some_and(|deadline| *deadline > Instant::now()))
            || active_account.is_some_and(|account| {
                crate::auth::active_account_id_from_record(expected).as_deref() != Some(account)
            })
        {
            return Ok(None);
        }
        let result = operation(&transaction)?;
        transaction
            .commit()
            .map_err(|error| format!("Failed to commit auth transaction: {error}"))?;
        Ok(Some(result))
    }

    pub fn load_auth_token(&self) -> Option<Vec<u8>> {
        let conn = self.conn.lock().unwrap();
        let record: Vec<u8> = conn.query_row(
            "SELECT encrypted_data FROM auth_tokens WHERE id = 1",
            [],
            |row| row.get(0),
        )
        .ok()?;
        (!self.rejected_auth_records.lock().unwrap().contains(&record)).then_some(record)
    }

    /// Inspect the persisted row even when this process has rejected it in
    /// memory. A failed 401 cleanup must not sign out a newer CLI account.
    pub(crate) fn load_raw_auth_token(&self) -> Result<Option<Vec<u8>>, String> {
        self.conn
            .lock()
            .unwrap()
            .query_row(
                "SELECT encrypted_data FROM auth_tokens WHERE id = 1",
                [],
                |row| row.get(0),
            )
            .optional()
            .map_err(|error| format!("Failed to inspect current auth record: {error}"))
    }

    /// Settle a locally suspended row before launching another sign-in.
    /// Automatic cleanup of an expired or rejected credential does not
    /// invalidate a fresh sign-in already started in another process.
    pub(crate) fn settle_rejected_auth_before_sign_in(&self) -> Result<bool, String> {
        let current = self.load_raw_auth_token().map_err(|error| {
            format!("Cannot start sign-in while auth storage cannot be inspected: {error}")
        })?;
        let Some(current) = current else {
            return Ok(false);
        };
        if !self.rejected_auth_records.lock().unwrap().contains(&current) {
            return Ok(false);
        }
        self.clear_auth_token_if_current(&current).map_err(|error| {
            format!("Cannot start sign-in until rejected account cleanup is saved: {error}")
        })
    }

    pub fn clear_auth_token(&self) -> Result<(), String> {
        let mut conn = self.conn.lock().unwrap();
        let transaction = conn
            .transaction()
            .map_err(|error| format!("Failed to clear auth token: {error}"))?;
        // An explicit sign-out must invalidate sign-ins already in flight,
        // even when no auth row remains after a rejected-session cleanup.
        Self::advance_auth_revision(&transaction, None)?;
        Self::erase_auth_record(&transaction)?;
        transaction
            .commit()
            .map_err(|error| format!("Failed to clear auth token: {error}"))
    }

    pub(crate) fn clear_auth_token_if_current(&self, expected: &[u8]) -> Result<bool, String> {
        // Even if SQLite cannot start or commit the revocation transaction,
        // reject this record for local and account-browser access now.
        self.rejected_auth_records.lock().unwrap().insert(expected.to_vec());
        self.verified_account_auth_records.lock().unwrap().remove(expected);
        self.with_current_auth(expected, None, true, |conn| {
            Self::require_persistent_auth_connection(conn)?;
            Self::erase_auth_record(conn)
        })
            .map(|cleared| cleared.is_some())
    }

    fn erase_auth_record(conn: &Connection) -> Result<(), String> {
        Self::revoke_account_sessions(conn, None)?;
        conn.execute(MARK_LEGACY_AUTH_TOKEN_HANDLED, [])
            .map_err(|error| format!("Failed to mark legacy auth token handled: {error}"))?;
        conn.execute("DELETE FROM auth_tokens WHERE id = 1", [])
            .map_err(|error| format!("Failed to clear auth token: {error}"))?;
        Ok(())
    }
}

// ── Web remote access sessions ──
//
// Persistence for paired browser devices. The auth layer
// (`web_remote::auth`) owns token generation, hashing and the
// constant-time compare; these methods are the storage primitives it
// builds on. All rows are `user_id`-agnostic (single local user, like
// the rest of the local desktop state).
impl DatabaseStore {
    fn row_to_web_remote_session(
        row: &rusqlite::Row<'_>,
    ) -> rusqlite::Result<WebRemoteSessionRecord> {
        Ok(WebRemoteSessionRecord {
            id: row.get(0)?,
            name: row.get(1)?,
            user_agent: row.get(2)?,
            token_hash: row.get(3)?,
            created_at: row.get(4)?,
            last_seen_at: row.get(5)?,
            approved: row.get::<_, i64>(6)? != 0,
            revoked: row.get::<_, i64>(7)? != 0,
            source: row.get(8)?,
            account_user_id: row.get(9)?,
        })
    }

    /// Insert a freshly paired device. `token_hash` is the SHA-256 hex of
    /// the plaintext bearer token (which the caller keeps only long enough
    /// to hand back to the browser once).
    pub fn web_remote_insert_session(
        &self,
        id: &str,
        name: Option<&str>,
        user_agent: Option<&str>,
        token_hash: &str,
        approved: bool,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "INSERT INTO web_remote_sessions
                (id, name, user_agent, token_hash, created_at, last_seen_at, approved, revoked, source)
             VALUES (?1, ?2, ?3, ?4, datetime('now'), datetime('now'), ?5, 0, 'pair')",
            params![id, name, user_agent, token_hash, approved as i64],
        )
        .map_err(|e| format!("Failed to insert web_remote session: {e}"))?;
        Ok(())
    }

    /// Insert a session admitted through account mode (`POST /api/pair-account`).
    /// Identical to [`web_remote_insert_session`] but tags the row
    /// `source = 'account'` and records the verified Codemux `account_user_id`
    /// (already checked to equal the desktop's own signed-in user), so the
    /// device list can distinguish account-minted from pairing-minted devices
    /// and the row carries an audit trail of which account admitted it.
    #[cfg(test)]
    pub fn web_remote_insert_account_session(
        &self,
        id: &str,
        name: Option<&str>,
        user_agent: Option<&str>,
        token_hash: &str,
        approved: bool,
        account_user_id: &str,
    ) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        Self::insert_web_remote_account_session(
            &conn, id, name, user_agent, token_hash, approved, account_user_id,
        )
    }

    /// Admit only against the active sign-in that predates verification.
    pub(crate) fn web_remote_insert_account_session_if_unchanged(
        &self,
        id: &str,
        name: Option<&str>,
        user_agent: Option<&str>,
        token_hash: &str,
        approved: bool,
        account_user_id: &str,
        verified_auth: &[u8],
    ) -> Result<bool, String> {
        self.with_current_auth(verified_auth, Some(account_user_id), false, |conn| {
            Self::insert_web_remote_account_session(
                conn, id, name, user_agent, token_hash, approved, account_user_id,
            )
        })
        .map(|inserted| inserted.is_some())
    }

    /// Resolve or create the account session for a relay browser's credential,
    /// against the active sign-in that predates verification. The auth record
    /// comparison, lookup and insert share one transaction. Revoked rows retain
    /// their browser binding so reconnecting cannot re-enroll the same browser.
    /// Concurrent dials resolve to the same row.
    pub(crate) fn web_remote_relay_session_if_unchanged(
        &self,
        account_user_id: &str,
        relay_browser_hash: &str,
        name: &str,
        approved: bool,
        verified_auth: &[u8],
    ) -> Result<Option<WebRemoteSessionRecord>, String> {
        self.with_current_auth(verified_auth, Some(account_user_id), false, |conn| {
            let find_session = || {
                conn.query_row(
                    "SELECT id, name, user_agent, token_hash, created_at, last_seen_at, approved, revoked, source, account_user_id
                     FROM web_remote_sessions WHERE account_user_id = ?1 AND relay_browser_hash = ?2",
                    params![account_user_id, relay_browser_hash],
                    Self::row_to_web_remote_session,
                )
            };
            match find_session() {
                Ok(row) => return Ok(row),
                Err(rusqlite::Error::QueryReturnedNoRows) => {}
                Err(e) => return Err(format!("Failed to read web_remote relay session: {e}")),
            }

            let id = uuid::Uuid::new_v4().to_string();
            // The relay browser has a separate credential and never receives
            // this HTTP bearer.
            let token_hash =
                crate::web_remote::auth::sha256_hex(&crate::web_remote::auth::random_token());
            conn.execute(
                "INSERT INTO web_remote_sessions
                    (id, token_hash, created_at, last_seen_at, approved, source, account_user_id, relay_browser_hash, name)
                 VALUES (?1, ?2, datetime('now'), datetime('now'), ?3, 'account', ?4, ?5, ?6)
                 ON CONFLICT(account_user_id, relay_browser_hash) DO NOTHING",
                params![id, token_hash, approved as i64, account_user_id, relay_browser_hash, name],
            )
            .map_err(|e| format!("Failed to insert web_remote relay session: {e}"))?;
            find_session().map_err(|e| format!("Failed to read web_remote relay session: {e}"))
        })
    }

    fn insert_web_remote_account_session(
        conn: &Connection,
        id: &str,
        name: Option<&str>,
        user_agent: Option<&str>,
        token_hash: &str,
        approved: bool,
        account_user_id: &str,
    ) -> Result<(), String> {
        conn.execute(
            "INSERT INTO web_remote_sessions
                (id, name, user_agent, token_hash, created_at, last_seen_at, approved, revoked, source, account_user_id)
             VALUES (?1, ?2, ?3, ?4, datetime('now'), datetime('now'), ?5, 0, 'account', ?6)",
            params![id, name, user_agent, token_hash, approved as i64, account_user_id],
        )
        .map_err(|e| format!("Failed to insert web_remote account session: {e}"))?;
        Ok(())
    }

    /// Fetch a single session by id, regardless of revoked/approved state.
    pub fn web_remote_get_session(&self, id: &str) -> Option<WebRemoteSessionRecord> {
        let conn = self.conn.lock().unwrap();
        conn.query_row(
            "SELECT id, name, user_agent, token_hash, created_at, last_seen_at, approved, revoked, source, account_user_id
             FROM web_remote_sessions WHERE id = ?1",
            params![id],
            Self::row_to_web_remote_session,
        )
        .ok()
    }

    /// Read the session and its host auth record from the same SQLite snapshot.
    pub(crate) fn try_web_remote_session_with_auth(
        &self,
        id: &str,
    ) -> Result<Option<(WebRemoteSessionRecord, Option<Vec<u8>>)>, String> {
        let conn = self.conn.lock().unwrap();
        let result: Option<(WebRemoteSessionRecord, Option<Vec<u8>>)> = conn.query_row(
            "SELECT s.id, s.name, s.user_agent, s.token_hash, s.created_at, s.last_seen_at,
                    s.approved, s.revoked, s.source, s.account_user_id, a.encrypted_data
             FROM web_remote_sessions s
             LEFT JOIN auth_tokens a ON s.source = 'account' AND a.id = 1
             WHERE s.id = ?1",
            params![id],
            |row| Ok((Self::row_to_web_remote_session(row)?, row.get(10)?)),
        )
        .optional()
        .map_err(|error| format!("Failed to read remote session: {error}"))?;
        let rejected = self.rejected_auth_records.lock().unwrap();
        let verified = self.verified_account_auth_records.lock().unwrap();
        Ok(result.map(|(session, record)| {
            let record = record.filter(|bytes| {
                !rejected.contains(bytes)
                    && (session.source != "account"
                        || verified.get(bytes).is_some_and(|deadline| *deadline > Instant::now()))
            });
            (session, record)
        }))
    }

    /// All non-revoked sessions, newest first. This is what the desktop
    /// device-management UI lists (pending devices included — the UI keys
    /// off `approved`).
    pub fn web_remote_list_sessions(&self) -> Vec<WebRemoteSessionRecord> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn.prepare(
            "SELECT id, name, user_agent, token_hash, created_at, last_seen_at, approved, revoked, source, account_user_id
             FROM web_remote_sessions WHERE revoked = 0 ORDER BY created_at DESC",
        ) {
            Ok(stmt) => stmt,
            Err(_) => return Vec::new(),
        };
        let rows = match stmt.query_map([], Self::row_to_web_remote_session) {
            Ok(rows) => rows,
            Err(_) => return Vec::new(),
        };
        rows.filter_map(|r| r.ok()).collect()
    }

    /// Every non-revoked session, used by the auth layer to resolve a
    /// presented bearer token via a constant-time hash compare. Returns
    /// `(id, token_hash, approved)` tuples so the auth layer never has to
    /// materialise the whole record just to authenticate.
    pub fn web_remote_active_session_hashes(&self) -> Vec<(String, String, bool)> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = match conn
            .prepare("SELECT id, token_hash, approved FROM web_remote_sessions WHERE revoked = 0")
        {
            Ok(stmt) => stmt,
            Err(_) => return Vec::new(),
        };
        let rows = match stmt.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                row.get::<_, String>(1)?,
                row.get::<_, i64>(2)? != 0,
            ))
        }) {
            Ok(rows) => rows,
            Err(_) => return Vec::new(),
        };
        rows.filter_map(|r| r.ok()).collect()
    }

    /// Bump `last_seen_at` to now. Best-effort; a failed touch is not fatal
    /// to a live connection.
    pub fn web_remote_touch_session(&self, id: &str) {
        let conn = self.conn.lock().unwrap();
        let _ = conn.execute(
            "UPDATE web_remote_sessions SET last_seen_at = datetime('now') WHERE id = ?1",
            params![id],
        );
    }

    /// Flip a pending session to approved (approval-mode flow).
    pub fn web_remote_set_session_approved(&self, id: &str, approved: bool) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE web_remote_sessions SET approved = ?2 WHERE id = ?1",
            params![id, approved as i64],
        )
        .map_err(|e| format!("Failed to update web_remote session approval: {e}"))?;
        Ok(())
    }

    /// Revoke a session. The row is kept (revoked = 1) for UI history; the
    /// auth layer treats it as dead from this point on.
    pub fn web_remote_revoke_session(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        conn.execute(
            "UPDATE web_remote_sessions SET revoked = 1 WHERE id = ?1",
            params![id],
        )
        .map_err(|e| format!("Failed to revoke web_remote session: {e}"))?;
        Ok(())
    }

    /// Hard-delete a session row only while it is still pending approval.
    /// Returns whether a row was removed, so a browser withdrawing its own
    /// request can tell "withdrawn" from "approved in the meantime".
    pub fn web_remote_delete_pending_session(&self, id: &str) -> Result<bool, String> {
        let conn = self.conn.lock().unwrap();
        let removed = conn
            .execute(
                "DELETE FROM web_remote_sessions WHERE id = ?1 AND approved = 0",
                params![id],
            )
            .map_err(|e| format!("Failed to withdraw web_remote session: {e}"))?;
        Ok(removed > 0)
    }

    pub(crate) fn web_remote_blocked_relay_browsers(
        &self,
        account_id: &str,
        auth_record: &[u8],
    ) -> Result<Vec<(String, Option<String>)>, String> {
        let conn = self.conn.lock().unwrap();
        let mut stmt = conn.prepare(
            "SELECT id, name FROM web_remote_sessions
             WHERE source = 'account' AND relay_browser_hash IS NOT NULL
               AND revoked = 1 AND account_user_id = ?1
               AND EXISTS (SELECT 1 FROM auth_tokens WHERE id = 1 AND encrypted_data = ?2)
             ORDER BY created_at DESC, id",
        ).map_err(|error| format!("Failed to list blocked relay browsers: {error}"))?;
        let rows = stmt
            .query_map(params![account_id, auth_record], |row| Ok((row.get(0)?, row.get(1)?)))
            .map_err(|error| format!("Failed to list blocked relay browsers: {error}"))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(|error| format!("Failed to list blocked relay browsers: {error}"))
    }

    /// Restore this exact browser's request. A second, explicit approval is
    /// still required, even when the host usually trusts new account browsers.
    /// The row keeps its browser binding but gets a new session id, so work
    /// authorized under the revoked id stays revoked after reapproval.
    pub(crate) fn web_remote_restore_relay_browser(
        &self,
        id: &str,
        account_id: &str,
        auth_record: &[u8],
    ) -> Result<bool, String> {
        let conn = self.conn.lock().unwrap();
        let new_id = uuid::Uuid::new_v4().to_string();
        conn.execute(
            "UPDATE web_remote_sessions SET id = ?4, approved = 0, revoked = 0
             WHERE id = ?1 AND source = 'account' AND relay_browser_hash IS NOT NULL
               AND revoked = 1 AND account_user_id = ?2
               AND EXISTS (SELECT 1 FROM auth_tokens WHERE id = 1 AND encrypted_data = ?3)",
            params![id, account_id, auth_record, new_id],
        )
        .map(|updated| updated != 0)
        .map_err(|error| format!("Failed to restore blocked relay browser: {error}"))
    }

    /// Reject a pending device. Keep a revoked row for relay browsers so
    /// automatic reconnect does not immediately recreate their request.
    pub fn web_remote_reject_session(&self, id: &str) -> Result<(), String> {
        let conn = self.conn.lock().unwrap();
        let updated = conn
            .execute(
                "UPDATE web_remote_sessions SET revoked = 1 WHERE id = ?1 AND relay_browser_hash IS NOT NULL",
                params![id],
            )
            .map_err(|e| format!("Failed to reject web_remote relay session: {e}"))?;
        if updated != 0 {
            return Ok(());
        }
        conn.execute("DELETE FROM web_remote_sessions WHERE id = ?1", params![id])
            .map_err(|e| format!("Failed to delete web_remote session: {e}"))?;
        Ok(())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn account_browser_requires_fresh_host_verification_after_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.sqlite");
        let browser_token = "browser-token";
        let browser_hash = crate::web_remote::auth::sha256_hex(browser_token);
        let user = crate::auth::AuthUser {
            id: "owner".into(),
            email: "owner@example.test".into(),
            name: None,
            image: None,
        };
        let db = DatabaseStore::test_file(&path);
        crate::auth::save_auth(&db, "host-token", "2099-01-01T00:00:00Z", Some(&user)).unwrap();
        db.web_remote_insert_account_session(
            "account-browser", None, None, &browser_hash, true, &user.id,
        ).unwrap();
        assert!(crate::web_remote::auth::authenticate(&db, browser_token).is_some());
        drop(db);

        let reopened = DatabaseStore::test_file(&path);
        assert!(crate::web_remote::auth::authenticate(&reopened, browser_token).is_none());
        let auth_record = reopened.load_auth_token().unwrap();
        assert!(reopened.mark_account_auth_verified_if_current(&auth_record));
        assert!(crate::web_remote::auth::authenticate(&reopened, browser_token).is_some());
    }

    #[test]
    fn verified_account_browser_expires_when_a_peer_cannot_persist_rejection() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.sqlite");
        let host = DatabaseStore::test_file(&path);
        let peer = DatabaseStore::test_file(&path);
        let user = crate::auth::AuthUser {
            id: "owner".into(),
            email: "owner@example.test".into(),
            name: None,
            image: None,
        };
        crate::auth::save_auth(&host, "host-token", "2099-01-01T00:00:00Z", Some(&user)).unwrap();
        let record = host.load_auth_token().unwrap();
        let browser_token = "browser-token";
        let browser_hash = crate::web_remote::auth::sha256_hex(browser_token);
        host.web_remote_insert_account_session(
            "account-browser", None, None, &browser_hash, true, &user.id,
        ).unwrap();
        assert!(crate::web_remote::auth::authenticate(&host, browser_token).is_some());

        // The peer received a definitive 401, but SQLite could not commit
        // revocation. The serving host has not yet learned of that rejection.
        peer.test_set_query_only(true);
        assert!(peer.clear_auth_token_if_current(&record).is_err());
        assert_eq!(host.load_raw_auth_token().unwrap(), Some(record.clone()));
        assert!(crate::web_remote::auth::authenticate(&host, browser_token).is_some());

        host.test_expire_account_auth_verification(&record);
        assert!(crate::web_remote::auth::authenticate(&host, browser_token).is_none());
        assert!(!host.web_remote_insert_account_session_if_unchanged(
            "new-account-browser", None, None, "new-browser-hash", true, &user.id, &record,
        ).unwrap());
        assert!(host.web_remote_get_session("new-account-browser").is_none());
    }

    #[test]
    fn failed_account_revocation_leaves_auth_and_sessions_intact() {
        let db = init_test_database();
        db.save_auth_token(b"sign-in fixture").unwrap();
        let revision = db.auth_session_revision().unwrap();
        db.web_remote_insert_account_session("account", None, None, "account-hash", true, "owner")
            .unwrap();
        db.web_remote_insert_session("pair", None, None, "pair-hash", true).unwrap();
        db.conn.lock().unwrap().execute_batch(
            "CREATE TRIGGER reject_fixture_revocation
             BEFORE UPDATE OF revoked ON web_remote_sessions WHEN NEW.revoked = 1
             BEGIN SELECT RAISE(ABORT, 'fixture rejected revocation'); END;",
        ).unwrap();

        assert!(db.clear_auth_token().unwrap_err().contains("fixture rejected revocation"));
        assert_eq!(db.auth_session_revision().unwrap(), revision);
        assert_eq!(db.load_auth_token().as_deref(), Some(b"sign-in fixture".as_slice()));
        assert!(!db.web_remote_get_session("account").unwrap().revoked);

        db.conn.lock().unwrap().execute_batch("DROP TRIGGER reject_fixture_revocation").unwrap();
        db.clear_auth_token().unwrap();
        assert!(db.load_auth_token().is_none());
        assert!(db.web_remote_get_session("account").unwrap().revoked);
        assert!(!db.web_remote_get_session("pair").unwrap().revoked);
    }

    #[test]
    fn a_failed_setting_write_rolls_back_the_auth_save_with_it() {
        let dir = tempfile::tempdir().unwrap();
        let db = init_test_file_database(&dir.path().join("codemux.db"));
        db.set_setting("web_remote.config", "before").unwrap();
        let revision = db.auth_session_revision().unwrap();
        db.execute_batch_for_test(
            "CREATE TEMP TRIGGER fail_remote_settings BEFORE UPDATE ON settings
             WHEN NEW.key = 'web_remote.config' BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        );
        let error = db
            .save_auth_token_and_setting_if_revision(b"new-session", Some("u1"), revision, ("web_remote.config", "after"))
            .unwrap_err();
        assert!(error.contains("injected"), "{error}");
        assert_eq!(db.load_auth_token(), None, "the auth record rolled back");
        assert_eq!(db.auth_session_revision().unwrap(), revision, "and so did the revision");
        assert_eq!(db.get_setting("web_remote.config").as_deref(), Some("before"));

        db.execute_batch_for_test("DROP TRIGGER fail_remote_settings;");
        assert!(db.save_auth_token_and_setting_if_revision(b"new-session", Some("u1"), revision, ("web_remote.config", "after")).unwrap());
        assert_eq!(db.load_auth_token().as_deref(), Some(&b"new-session"[..]));
        assert_eq!(db.get_setting("web_remote.config").as_deref(), Some("after"));
        assert_eq!(db.auth_session_revision().unwrap(), revision + 1);
        // A stale revision writes nothing, the setting included.
        assert!(!db.save_auth_token_and_setting_if_revision(b"stale", None, revision, ("web_remote.config", "stale")).unwrap());
        assert_eq!(db.get_setting("web_remote.config").as_deref(), Some("after"));
    }

    #[test]
    fn the_in_memory_fallback_refuses_a_change_that_must_survive_a_restart() {
        let memory = DatabaseStore::new_in_memory();
        assert_eq!(memory.require_persistent_storage().unwrap_err(), NOT_DURABLE);
        let revision = memory.auth_session_revision().unwrap();
        let refused = memory.save_auth_token_and_setting_if_revision(b"s", Some("u1"), revision, ("web_remote.config", "x"));
        assert_eq!(refused.unwrap_err(), NOT_DURABLE);
        assert_eq!(memory.load_auth_token(), None);
        assert_eq!(memory.auth_session_revision().unwrap(), revision);
        let dir = tempfile::tempdir().unwrap();
        assert!(init_test_file_database(&dir.path().join("codemux.db")).require_persistent_storage().is_ok());
    }

    #[test]
    fn auth_revision_migration_preserves_existing_auth_and_survives_reopen() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.sqlite");
        {
            let legacy = Connection::open(&path).unwrap();
            legacy
                .execute_batch(
                    "CREATE TABLE auth_tokens (
                    id INTEGER PRIMARY KEY CHECK (id = 1),
                    encrypted_data BLOB NOT NULL,
                    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
                );",
                )
                .unwrap();
            legacy.execute(
                "INSERT INTO auth_tokens (id, encrypted_data) VALUES (1, ?1)",
                params![b"legacy-token".as_slice()],
            ).unwrap();
        }

        let desktop = DatabaseStore::test_file(&path);
        let initial = desktop.auth_session_revision().unwrap();
        assert_eq!(
            desktop.load_auth_token().as_deref(),
            Some(b"legacy-token".as_slice())
        );
        desktop.clear_auth_token().unwrap();
        assert_eq!(desktop.auth_session_revision().unwrap(), initial + 1);
        drop(desktop);

        let reopened = DatabaseStore::test_file(&path);
        assert_eq!(reopened.auth_session_revision().unwrap(), initial + 1);
        assert!(reopened.load_auth_token().is_none());
        assert!(!reopened
            .save_auth_token_if_revision(b"stale-token", None, initial)
            .unwrap());
        assert!(reopened.load_auth_token().is_none());
    }

    #[test]
    fn rejected_cleanup_does_not_cancel_a_sign_in_started_in_another_process() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.sqlite");
        let host = DatabaseStore::test_file(&path);
        let cli = DatabaseStore::test_file(&path);
        host.save_auth_token(b"rejected-token").unwrap();
        host.web_remote_insert_account_session(
            "old-browser", None, None, "old-browser-hash", true, "old-account",
        ).unwrap();
        let rejected = host.load_raw_auth_token().unwrap().unwrap();

        // The serving process rejects the old token while the database is
        // unwritable. The CLI cannot see its in-memory rejection and starts a
        // fresh sign-in before the serving process can finish cleanup.
        host.test_set_query_only(true);
        assert!(host.clear_auth_token_if_current(&rejected).is_err());
        let launch_revision = cli.auth_session_revision().unwrap();
        host.test_set_query_only(false);
        assert!(host.clear_auth_token_if_current(&rejected).unwrap());
        assert_eq!(cli.auth_session_revision().unwrap(), launch_revision);
        assert!(host.load_raw_auth_token().unwrap().is_none());
        assert!(host.web_remote_get_session("old-browser").unwrap().revoked);

        assert!(cli.save_auth_token_if_revision(b"fresh-token", None, launch_revision).unwrap());
        assert_eq!(host.load_raw_auth_token().unwrap().as_deref(), Some(b"fresh-token".as_slice()));

        // Real sign-out and replacement still invalidate a sign-in launched
        // against the previous revision, including after rejected cleanup.
        let before_sign_out = cli.auth_session_revision().unwrap();
        host.clear_auth_token().unwrap();
        assert!(!cli.save_auth_token_if_revision(b"stale-after-sign-out", None, before_sign_out).unwrap());
        let before_replacement = cli.auth_session_revision().unwrap();
        host.save_auth_token(b"replacement-token").unwrap();
        assert!(!cli.save_auth_token_if_revision(b"stale-after-replacement", None, before_replacement).unwrap());
        assert_eq!(cli.load_raw_auth_token().unwrap().as_deref(), Some(b"replacement-token".as_slice()));
    }

    #[test]
    fn failed_expiry_cleanup_preserves_pending_sign_in_after_recovery() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("auth.sqlite");
        let host = DatabaseStore::test_file(&path);
        let cli = DatabaseStore::test_file(&path);
        host.save_auth_token(b"expired-token").unwrap();
        let expired = host.load_raw_auth_token().unwrap().unwrap();

        host.test_set_query_only(true);
        assert!(host.clear_auth_token_if_current(&expired).is_err());
        let launch_revision = cli.auth_session_revision().unwrap();
        host.test_set_query_only(false);
        assert!(host.settle_rejected_auth_before_sign_in().unwrap());
        assert_eq!(cli.auth_session_revision().unwrap(), launch_revision);
        assert!(cli.save_auth_token_if_revision(b"fresh-token", None, launch_revision).unwrap());
        assert_eq!(host.load_raw_auth_token().unwrap().as_deref(), Some(b"fresh-token".as_slice()));
    }

    #[test]
    fn account_writes_and_admission_require_the_auth_record_from_before_verification() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("sessions.sqlite");
        let desktop = DatabaseStore::test_file(&path);
        let cli = DatabaseStore::from_connection(open_connection(&path).unwrap());
        let owner = crate::auth::AuthUser {
            id: "owner".into(), email: "fixture@example.test".into(), name: None, image: None,
        };
        let expiry = "2099-01-01T00:00:00Z";
        crate::auth::save_auth(&desktop, "first-session", expiry, Some(&owner)).unwrap();
        let first = desktop.load_auth_token().unwrap();

        let admit_relay = |browser: &str, snapshot: &[u8]| {
            desktop.web_remote_relay_session_if_unchanged(
                &owner.id, browser, browser, false, snapshot,
            ).unwrap()
        };
        let old_relay = admit_relay("old-browser", &first).unwrap();
        assert!(!old_relay.approved && !old_relay.revoked);
        assert_eq!(admit_relay("old-browser", &first).unwrap().id, old_relay.id);

        cli.clear_auth_token().unwrap();
        assert!(!desktop.save_auth_token_if_current(&first, &first, Some(&owner.id)).unwrap());
        assert!(desktop.load_auth_token().is_none());
        crate::auth::save_auth(&cli, "replacement-session", expiry, Some(&owner)).unwrap();
        let current = desktop.load_auth_token().unwrap();
        assert!(!desktop.clear_auth_token_if_current(&first).unwrap());
        assert!(!desktop.save_auth_token_if_current(&first, &first, None).unwrap());
        assert!(!desktop.web_remote_insert_account_session_if_unchanged(
            "old-direct", None, None, "old-hash", true, &owner.id, &first,
        ).unwrap());
        assert!(admit_relay("stale-browser", &first).is_none());
        assert_eq!(desktop.load_auth_token(), Some(current.clone()));
        assert!(desktop.web_remote_get_session(&old_relay.id).unwrap().revoked);
        // Sign-out revocation keeps the browser binding, so the same browser
        // needs the owner to restore it rather than silently re-enrolling.
        assert!(admit_relay("old-browser", &current).is_none());
        assert!(desktop.mark_account_auth_verified_if_current(&current));
        assert!(admit_relay("old-browser", &current).unwrap().revoked);
        let new_relay = admit_relay("new-browser", &current).unwrap();
        assert!(!new_relay.approved && !new_relay.revoked);
        assert!(desktop.web_remote_insert_account_session_if_unchanged(
            "new-direct", None, None, "new-hash", true, &owner.id, &current,
        ).unwrap());

        crate::auth::save_auth(&cli, "expired", "2000-01-01T00:00:00Z", Some(&owner)).unwrap();
        let expired = desktop.load_auth_token().unwrap();
        assert!(admit_relay("expired-browser", &expired).is_none());
        assert!(!desktop.web_remote_insert_account_session_if_unchanged(
            "expired-direct", None, None, "expired-hash", true, &owner.id, &expired,
        ).unwrap());
    }

    fn sample_turn_checkpoint(
        thread_id: &str,
        turn_index: i64,
        nonce: &str,
        transcript_cutoff_id: i64,
    ) -> AgentChatTurnCheckpointRecord {
        AgentChatTurnCheckpointRecord {
            thread_id: thread_id.to_string(),
            workspace_id: "ws-checkpoint".to_string(),
            repo_path: "/tmp/checkpoint-repo".to_string(),
            turn_index,
            client_nonce: Some(nonce.to_string()),
            transcript_cutoff_id,
            ref_name: format!("refs/codemux/turn-checkpoints/{thread_id}/{turn_index}"),
            snapshot_commit: format!("snapshot-{turn_index}"),
            head_commit: "head".to_string(),
            branch: Some("main".to_string()),
            created_at: String::new(),
        }
    }

    #[test]
    fn usage_resume_rows_arm_fire_once_and_cascade() {
        let db = init_test_database();
        let thread_id = "usage-resume";
        db.upsert_agent_chat_session(thread_id, "ws", None, "claude")
            .unwrap();
        assert!(db.get_agent_chat_usage_resume(thread_id).is_none());

        db.upsert_agent_chat_usage_resume(thread_id, "claude", Some(1_000))
            .unwrap();
        assert!(db.list_due_agent_chat_usage_resumes(999).is_empty());
        let due = db.list_due_agent_chat_usage_resumes(1_000);
        assert_eq!(due.len(), 1);
        assert_eq!(due[0].attempts, 0);

        // Firing disarms and counts; a second fire of the same row is refused.
        assert!(db.mark_agent_chat_usage_resume_fired(&due[0]).unwrap());
        assert!(!db.mark_agent_chat_usage_resume_fired(&due[0]).unwrap());
        let row = db.get_agent_chat_usage_resume(thread_id).unwrap();
        assert_eq!(row.resume_at_ms, None);
        assert_eq!(row.attempts, 1);
        assert!(db.list_due_agent_chat_usage_resumes(i64::MAX).is_empty());

        // Re-arming keeps the attempt count.
        db.upsert_agent_chat_usage_resume(thread_id, "claude", Some(2_000))
            .unwrap();
        assert_eq!(db.get_agent_chat_usage_resume(thread_id).unwrap().attempts, 1);

        assert!(db.delete_agent_chat_usage_resume(thread_id).unwrap());
        assert!(!db.delete_agent_chat_usage_resume(thread_id).unwrap());

        db.upsert_agent_chat_usage_resume(thread_id, "claude", Some(3_000))
            .unwrap();
        db.delete_agent_chat_session(thread_id).unwrap();
        assert!(db.get_agent_chat_usage_resume(thread_id).is_none());
    }

    #[test]
    fn usage_resume_claim_rejects_rearmed_or_replaced_snapshots() {
        let db = init_test_database();
        let id = "usage-resume-rearmed";
        db.upsert_agent_chat_session(id, "ws", None, "claude")
            .unwrap();
        db.upsert_agent_chat_usage_resume(id, "claude", Some(1_000))
            .unwrap();
        let due = db.list_due_agent_chat_usage_resumes(1_000).remove(0);
        db.upsert_agent_chat_usage_resume(id, "claude", Some(10_000))
            .unwrap();
        assert!(!db.mark_agent_chat_usage_resume_fired(&due).unwrap());
        assert!(!db.disarm_agent_chat_usage_resume(&due).unwrap());
        assert_eq!(
            db.get_agent_chat_usage_resume(id).unwrap().resume_at_ms,
            Some(10_000)
        );
        assert_eq!(db.get_agent_chat_usage_resume(id).unwrap().attempts, 0);

        db.upsert_agent_chat_usage_resume(id, "codex", Some(1_000))
            .unwrap();
        assert!(!db.mark_agent_chat_usage_resume_fired(&due).unwrap());
        db.upsert_agent_chat_usage_resume(id, "claude", Some(1_000))
            .unwrap();
        assert!(db.mark_agent_chat_usage_resume_fired(&due).unwrap());
        db.upsert_agent_chat_usage_resume(id, "claude", Some(1_000))
            .unwrap();
        assert!(!db.mark_agent_chat_usage_resume_fired(&due).unwrap());
        assert_eq!(db.get_agent_chat_usage_resume(id).unwrap().attempts, 1);
    }

    #[test]
    fn ask_turn_policy_survives_usage_resume_lookup() {
        let db = init_test_database();
        let thread_id = "usage-resume-text";
        db.upsert_agent_chat_session(thread_id, "ws", None, "claude")
            .unwrap();
        assert_eq!(db.latest_agent_chat_user_prompt(thread_id, "[Resumed"), None);
        db.append_agent_chat_message(
            thread_id,
            r#"{"type":"user_message","thread_id":"usage-resume-text","text":"do the thing"}"#,
        )
        .unwrap();
        db.append_agent_chat_message(
            thread_id,
            r#"{"type":"item_completed","thread_id":"usage-resume-text","text":"not a user row"}"#,
        )
        .unwrap();
        db.append_agent_chat_message(
            thread_id,
            r#"{"type":"user_message","thread_id":"usage-resume-text","text":"[Resumed automatically ...]"}"#,
        )
        .unwrap();
        assert_eq!(
            db.latest_agent_chat_user_prompt(thread_id, "[Resumed"),
            Some(("do the thing".into(), false))
        );
        db.append_agent_chat_message(
            thread_id,
            r#"{"type":"user_message","thread_id":"usage-resume-text","text":"explain the code","ask_turn":true}"#,
        ).unwrap();
        db.append_agent_chat_message(
            thread_id,
            r#"{"type":"user_message","thread_id":"usage-resume-text","text":"[Resumed automatically ...]"}"#,
        ).unwrap();
        assert_eq!(
            db.latest_agent_chat_user_prompt(thread_id, "[Resumed"),
            Some(("explain the code".into(), true)),
        );
    }

    #[test]
    fn claude_turn_revert_commits_cursor_and_checkpoint_identities_together() {
        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("chat.sqlite");
        let db = DatabaseStore::test_file(&path);
        let thread = "claude-thread";
        db.upsert_agent_chat_session(thread, "ws", Some("/repo"), "claude")
            .unwrap();
        let original = uuid::Uuid::new_v4().to_string();
        let forked = uuid::Uuid::new_v4();
        db.set_agent_chat_sdk_session_id(thread, &original).unwrap();
        let add_turn = |index, nonce| {
            let id = uuid::Uuid::new_v4();
            let turn_id = format!("claude-turn-{id}");
            let before = db.agent_chat_transcript_cutoff(thread).unwrap();
            db.upsert_agent_chat_turn_checkpoint(&sample_turn_checkpoint(thread, index, nonce, before))
                .unwrap();
            if index == 2 {
                let early_reply = serde_json::json!({"type": "item_completed", "turn_id": turn_id});
                db.append_agent_chat_message(thread, &early_reply.to_string())
                    .unwrap();
            }
            let payload =
                serde_json::json!({"type": "user_message", "client_nonce": nonce, "text": "same"});
            let row = db
                .control_append_user_message(thread, &payload.to_string(), &turn_id, false)
                .unwrap()
                .unwrap();
            let record = db
                .bind_agent_chat_turn_checkpoint_transcript(thread, nonce, row)
                .unwrap()
                .unwrap();
            assert_eq!(record.transcript_cutoff_id, before);
            assert_eq!(db.claude_checkpoint_prompt_id(&record).unwrap(), id);
            (record, id)
        };
        let (first, first_id) = add_turn(1, "one");
        let (second, _) = add_turn(2, "two");
        let new_first_id = uuid::Uuid::new_v4();
        let stage = |original_session_id| ClaudeTurnRevert {
            original_session_id,
            session_id: Some(forked),
            prompt_ids: HashMap::from([(first_id, new_first_id)]),
        };
        let cut = |revert| {
            db.finalize_agent_chat_turn_revert(thread, 2, second.transcript_cutoff_id, Some(revert))
        };
        assert!(cut(stage("outdated cursor")).is_err());
        assert_eq!(
            db.get_agent_chat_session(thread).unwrap().sdk_session_id,
            Some(original.clone())
        );
        assert_eq!(db.list_agent_chat_turn_checkpoints(thread).len(), 2);
        assert_eq!(db.claude_checkpoint_prompt_id(&first).unwrap(), first_id);
        cut(stage(&original)).unwrap();
        drop(db);

        let reopened = DatabaseStore::test_file(&path);
        let forked = forked.to_string();
        assert_eq!(
            reopened
                .get_agent_chat_session(thread)
                .unwrap()
                .sdk_session_id
                .as_deref(),
            Some(forked.as_str())
        );
        assert_eq!(reopened.list_agent_chat_turn_checkpoints(thread).len(), 1);
        assert_eq!(
            reopened.agent_chat_transcript_cutoff(thread).unwrap(),
            second.transcript_cutoff_id
        );
        assert_eq!(
            reopened.claude_checkpoint_prompt_id(&first).unwrap(),
            new_first_id
        );
        assert!(reopened.claude_checkpoint_prompt_id(&second).is_err());
        reopened
            .finalize_agent_chat_turn_revert(
                thread,
                1,
                first.transcript_cutoff_id,
                Some(ClaudeTurnRevert {
                    original_session_id: &forked,
                    session_id: None,
                    prompt_ids: HashMap::new(),
                }),
            )
            .unwrap();
        assert!(reopened
            .get_agent_chat_session(thread)
            .unwrap()
            .sdk_session_id
            .is_none());
        assert!(reopened.list_agent_chat_turn_checkpoints(thread).is_empty());
    }

    #[test]
    fn turn_checkpoint_timeline_binds_prunes_and_finalizes_exactly() {
        let db = init_test_database();
        let thread_id = "turn-timeline";
        db.upsert_agent_chat_session(
            thread_id,
            "ws-checkpoint",
            Some("/tmp/checkpoint-repo"),
            "codex",
        )
        .unwrap();
        assert!(!db.has_agent_chat_turn_checkpoints(thread_id));

        db.upsert_agent_chat_turn_checkpoint(&sample_turn_checkpoint(
            thread_id,
            1,
            "nonce-1",
            0,
        ))
        .unwrap();
        let user_1 = db
            .append_agent_chat_message(
                thread_id,
                r#"{"type":"user_message","text":"one","images":[{"path":"/tmp/one.png"}]}"#,
            )
            .unwrap()
            .unwrap();
        let first = db
            .bind_agent_chat_turn_checkpoint_transcript(thread_id, "nonce-1", user_1)
            .unwrap()
            .unwrap();
        assert_eq!(first.transcript_cutoff_id, user_1 - 1);
        db.append_agent_chat_message(thread_id, r#"{"type":"turn_completed"}"#)
            .unwrap();

        db.upsert_agent_chat_turn_checkpoint(&sample_turn_checkpoint(
            thread_id,
            2,
            "nonce-2",
            db.agent_chat_transcript_cutoff(thread_id).unwrap(),
        ))
        .unwrap();
        let user_2 = db
            .append_agent_chat_message(
                thread_id,
                r#"{"type":"user_message","text":"two","images":[{"path":"/tmp/two.png"}]}"#,
            )
            .unwrap()
            .unwrap();
        let second = db
            .bind_agent_chat_turn_checkpoint_transcript(thread_id, "nonce-2", user_2)
            .unwrap()
            .unwrap();
        assert_eq!(second.transcript_cutoff_id, user_2 - 1);
        db.append_agent_chat_message(
            thread_id,
            r#"{"type":"item_completed","item":{"kind":"assistant_text","text":"[a](/tmp/a.png)","retained_images":[{"source":"/tmp/a.png","path":"/tmp/kept-a.png"}]}}"#,
        )
        .unwrap();
        db.append_agent_chat_message(thread_id, r#"{"type":"turn_completed"}"#)
            .unwrap();

        db.upsert_agent_chat_turn_checkpoint(&sample_turn_checkpoint(
            thread_id,
            3,
            "nonce-3",
            db.agent_chat_transcript_cutoff(thread_id).unwrap(),
        ))
        .unwrap();
        let user_3 = db
            .append_agent_chat_message(
                thread_id,
                r#"{"type":"user_message","text":"three"}"#,
            )
            .unwrap()
            .unwrap();
        let third = db
            .bind_agent_chat_turn_checkpoint_transcript(thread_id, "nonce-3", user_3)
            .unwrap()
            .unwrap();
        db.append_agent_chat_message(thread_id, r#"{"type":"turn_completed"}"#)
            .unwrap();

        assert!(db.has_agent_chat_turn_checkpoints(thread_id));
        assert_eq!(
            db.next_agent_chat_turn_checkpoint_index(thread_id).unwrap(),
            4
        );
        assert!(db
            .bind_agent_chat_turn_checkpoint_transcript(thread_id, "missing", user_3)
            .unwrap()
            .is_none());

        let pruned = db.prune_agent_chat_turn_checkpoints(thread_id, 2).unwrap();
        assert_eq!(pruned, vec![(first.repo_path, first.ref_name)]);
        let retained = db.list_agent_chat_turn_checkpoints(thread_id);
        assert_eq!(
            retained
                .iter()
                .map(|checkpoint| checkpoint.turn_index)
                .collect::<Vec<_>>(),
            vec![2, 3]
        );

        let removed = db
            .finalize_agent_chat_turn_revert(thread_id, 2, second.transcript_cutoff_id, None)
            .unwrap();
        assert_eq!(
            removed.removed_refs,
            vec![
                (second.repo_path, second.ref_name),
                (third.repo_path, third.ref_name),
            ]
        );
        // Attachment payloads are partitioned across the cutoff so the
        // command layer can unlink only the files nothing references now.
        // A reverted reply's kept image copies are among them.
        assert_eq!(removed.removed_image_payloads.len(), 2);
        assert!(removed.removed_image_payloads[0].contains("/tmp/two.png"));
        assert!(removed.removed_image_payloads[1].contains("/tmp/kept-a.png"));
        assert_eq!(removed.retained_image_payloads.len(), 1);
        assert!(removed.retained_image_payloads[0].contains("/tmp/one.png"));
        assert_eq!(db.list_agent_chat_messages(thread_id).len(), 2);
        assert!(!db.has_agent_chat_turn_checkpoints(thread_id));
    }

    #[test]
    fn migration_drops_retired_orchestration_history() {
        let db = init_test_database();
        let conn = db.conn.lock().unwrap();
        conn.execute_batch(
            "CREATE TABLE openflow_history (id TEXT PRIMARY KEY);\n\
             INSERT INTO openflow_history (id) VALUES ('legacy-run');",
        )
        .unwrap();

        create_schema(&conn).unwrap();

        let exists: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sqlite_master \
                 WHERE type = 'table' AND name = 'openflow_history'",
                [],
                |row| row.get(0),
            )
            .unwrap();
        assert_eq!(exists, 0);
    }

    #[test]
    fn usage_ledger_round_trip_and_range_filter() {
        let db = init_test_database();
        let day = 86_400_000i64;
        let now = 1_800_000_000_000i64;

        db.insert_usage_row(
            now,
            "t1",
            Some("ws1"),
            "claude",
            Some("claude-opus-4-5"),
            false,
            100,
            20,
            3_000,
            500,
            0,
            Some(1.25),
            Some("table"),
        )
        .unwrap();
        // A subagent row on the same thread.
        db.insert_usage_row(
            now,
            "t1",
            Some("ws1"),
            "claude",
            Some("claude-haiku-4-5"),
            true,
            40,
            10,
            0,
            0,
            0,
            Some(0.01),
            Some("table"),
        )
        .unwrap();
        // A metered row in another workspace.
        db.insert_usage_row(
            now,
            "t2",
            Some("ws2"),
            "opencode",
            Some("openrouter/kimi-k2"),
            false,
            5,
            5,
            0,
            0,
            0,
            None,
            None,
        )
        .unwrap();
        // Well outside any window the dashboard asks for.
        db.insert_usage_row(
            now - 90 * day,
            "t9",
            Some("ws9"),
            "codex",
            None,
            false,
            999,
            999,
            0,
            0,
            0,
            Some(50.0),
            Some("table"),
        )
        .unwrap();

        let rows = db.usage_rows_since(now - 7 * day).unwrap();
        assert_eq!(rows.len(), 3, "the 90-day-old row is filtered out in SQL");

        let first = &rows[0];
        assert_eq!(first.thread_id, "t1");
        assert_eq!(first.workspace_id.as_deref(), Some("ws1"));
        assert_eq!(first.provider, "claude");
        assert_eq!(first.model.as_deref(), Some("claude-opus-4-5"));
        assert!(!first.subagent);
        assert_eq!(first.input_tokens, 100);
        assert_eq!(first.cache_read_tokens, 3_000);
        assert_eq!(first.cost_usd, Some(1.25));
        // The four buckets are disjoint, so the total is their sum.
        assert_eq!(first.total_tokens(), 3_620);

        // The subagent flag and a NULL model/cost both survive the trip.
        assert!(rows[1].subagent);
        assert!(rows[2].model.is_some());
        assert_eq!(rows[2].cost_usd, None);
    }

    /// The ledger must OUTLIVE the chat it came from. `agent_chat_messages`
    /// cascades on session delete; deleting a chat from the history
    /// dropdown must not rewrite last month's spend.
    /// v12 backfill: rows written before `cost_source` existed get
    /// labeled 'table'. Conservative by construction — an OpenCode row
    /// that was actually catalogue-priced is indistinguishable after the
    /// fact, so it is labeled 'table' too.
    #[test]
    fn migration_backfills_cost_source_for_priced_rows_only() {
        let db = init_test_database();
        let now = 1_800_000_000_000i64;
        {
            let conn = db.conn.lock().unwrap();
            // Simulate pre-v12 rows: written with a NULL cost_source.
            conn.execute(
                "INSERT INTO agent_usage_ledger
                   (created_at, thread_id, provider, model, subagent,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                    cost_usd, cost_source)
                 VALUES (?1, 'legacy-priced', 'claude', 'm', 0, 10, 10, 0, 0, 1.5, NULL)",
                params![now],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO agent_usage_ledger
                   (created_at, thread_id, provider, model, subagent,
                    input_tokens, output_tokens, cache_read_tokens, cache_write_tokens,
                    cost_usd, cost_source)
                 VALUES (?1, 'legacy-unpriced', 'opencode', 'm', 0, 10, 10, 0, 0, NULL, NULL)",
                params![now],
            )
            .unwrap();
            // Re-run the migrations (idempotent) to fire the backfill.
            create_schema(&conn).unwrap();
        }

        let rows = db.usage_rows_since(0).unwrap();
        let priced = rows
            .iter()
            .find(|r| r.thread_id == "legacy-priced")
            .unwrap();
        let unpriced = rows
            .iter()
            .find(|r| r.thread_id == "legacy-unpriced")
            .unwrap();
        assert_eq!(priced.cost_source.as_deref(), Some("table"));
        // A row with no cost must stay unlabeled — labeling it would
        // claim a price that was never computed.
        assert!(unpriced.cost_source.is_none());
        // The new column defaults to 0 for pre-existing rows.
        assert_eq!(priced.reasoning_tokens, 0);
    }

    /// `reasoning_tokens` is a subset of output and must never inflate a
    /// total or the resume baseline's four billable terms.
    #[test]
    fn reasoning_round_trips_without_entering_the_total() {
        let db = init_test_database();
        db.insert_usage_row(
            1_800_000_000_000,
            "t1",
            Some("ws"),
            "codex",
            Some("gpt-5-codex"),
            false,
            10,
            40,
            0,
            0,
            25,
            Some(1.0),
            Some("table"),
        )
        .unwrap();
        let rows = db.usage_rows_since(0).unwrap();
        assert_eq!(rows[0].reasoning_tokens, 25);
        assert_eq!(
            rows[0].total_tokens(),
            50,
            "reasoning excluded from the sum"
        );
        assert_eq!(rows[0].observed_input(), 10);

        // …but the baseline DOES carry it, so a resumed Codex thread
        // does not re-record its reasoning history.
        let (i, o, cr, cw, reasoning) = db.recorded_usage_totals("t1", "codex").unwrap();
        assert_eq!((i, o, cr, cw), (10, 40, 0, 0));
        assert_eq!(reasoning, 25);
    }

    /// Re-scanning provider history is a no-op, while a growing response
    /// updates the same natural record instead of freezing a partial row.
    #[test]
    fn provider_rows_are_idempotent_and_growing_rows_update() {
        let db = init_test_database();
        let insert = || {
            db.upsert_provider_usage_row(
                "claude:sess-1:msg_A",
                1_800_000_000_000,
                "claude:sess-1",
                "claude",
                Some("claude-opus-4-5"),
                false,
                100,
                20,
                0,
                0,
                0,
                Some(1.0),
                Some("table"),
            )
        };
        assert!(insert().unwrap(), "first scan writes the row");
        assert!(!insert().unwrap(), "second scan is a no-op");
        assert_eq!(db.usage_rows_since(0).unwrap().len(), 1);

        assert!(db
            .upsert_provider_usage_row(
                "claude:sess-1:msg_A",
                1_800_000_000_001,
                "claude:sess-1",
                "claude",
                Some("claude-opus-4-5"),
                false,
                100,
                80,
                0,
                0,
                0,
                Some(2.0),
                Some("table"),
            )
            .unwrap());
        let grown = db.usage_rows_since(0).unwrap();
        assert_eq!(grown.len(), 1, "same provider record, still one row");
        assert_eq!(grown[0].output_tokens, 80);
        assert_eq!(grown[0].cost_usd, Some(2.0));

        // A different key is a different row.
        db.upsert_provider_usage_row(
            "claude:sess-1:msg_B",
            1_800_000_000_000,
            "claude:sess-1",
            "claude",
            Some("claude-opus-4-5"),
            false,
            5,
            5,
            0,
            0,
            0,
            None,
            None,
        )
        .unwrap();
        assert_eq!(db.usage_rows_since(0).unwrap().len(), 2);
    }

    #[test]
    fn grok_live_usage_is_idempotent_and_preserves_exact_or_unknown_cost() {
        let db = init_test_database();
        db.upsert_agent_chat_session("grok-thread", "ws-grok", Some("/repo"), "grok")
            .unwrap();

        assert!(db
            .upsert_grok_live_usage_row(
                "grok:grok-thread:turn-1",
                1_800_000_000_000,
                "grok-thread",
                Some("grok-future"),
                false,
                100,
                10,
                20,
                5,
                3,
                Some(0.25),
                Some("provider"),
            )
            .unwrap());
        // A replay of the same terminal turn upserts its stable key rather
        // than creating a second charge.
        db.upsert_grok_live_usage_row(
            "grok:grok-thread:turn-1",
            1_800_000_000_000,
            "grok-thread",
            Some("grok-future"),
            false,
            100,
            10,
            20,
            5,
            3,
            Some(0.25),
            Some("provider"),
        )
        .unwrap();
        // Missing cost is authoritative too: do not invent a table estimate.
        db.upsert_grok_live_usage_row(
            "grok:grok-thread:turn-2",
            1_800_000_000_001,
            "grok-thread",
            Some("grok-future"),
            false,
            7,
            2,
            0,
            0,
            0,
            None,
            None,
        )
        .unwrap();

        let rows = db.usage_rows_since(0).unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].workspace_id.as_deref(), Some("ws-grok"));
        assert_eq!(rows[0].provider, "grok");
        assert_eq!(rows[0].source, "live");
        assert_eq!(rows[0].total_tokens(), 135);
        assert_eq!(rows[0].reasoning_tokens, 3);
        assert_eq!(rows[0].cost_usd, Some(0.25));
        assert_eq!(rows[0].cost_source.as_deref(), Some("provider"));
        assert_eq!(rows[1].cost_usd, None);
        assert_eq!(rows[1].cost_source, None);
    }

    /// A corrected importer rebuilds only its derived cache. Exact Grok live
    /// rows have no provider-history replacement and must survive.
    #[test]
    fn resetting_usage_history_preserves_exact_grok_live_rows() {
        let db = init_test_database();
        db.upsert_provider_usage_row(
            "claude:msg_A:req_1",
            1_800_000_000_000,
            "claude:sess-1",
            "claude",
            Some("claude-opus-4-5"),
            false,
            100,
            20,
            0,
            0,
            0,
            Some(1.0),
            Some("table"),
        )
        .unwrap();
        db.upsert_grok_live_usage_row(
            "grok:thread-live:turn-1",
            1_800_000_000_000,
            "thread-live",
            Some("grok-future"),
            false,
            10,
            40,
            0,
            0,
            0,
            Some(2.0),
            Some("provider"),
        )
        .unwrap();
        db.set_usage_import_state("/logs/a.jsonl", 1, 2, 2, 3)
            .unwrap();
        assert_eq!(db.usage_rows_since(0).unwrap().len(), 2);

        assert_eq!(
            db.reset_usage_history().unwrap(),
            1,
            "only the rebuildable provider-history row"
        );

        let rows = db.usage_rows_since(0).unwrap();
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].provider, "grok");
        assert_eq!(rows[0].source, "live");
        // The per-file state must go with it, or the rebuild scan would
        // skip every unchanged file and import nothing.
        assert!(db.usage_import_state("/logs/a.jsonl").unwrap().is_none());

        // And the same key can be re-imported afterwards.
        assert!(db
            .upsert_provider_usage_row(
                "claude:msg_A:req_1",
                1_800_000_000_000,
                "claude:sess-1",
                "claude",
                Some("claude-opus-4-5"),
                false,
                100,
                20,
                0,
                0,
                0,
                Some(3.0),
                Some("table"),
            )
            .unwrap());
    }

    #[test]
    fn provider_rows_are_tagged_and_carry_no_workspace() {
        let db = init_test_database();
        db.upsert_provider_usage_row(
            "codex:roll-1",
            1_800_000_000_000,
            "codex:roll-1",
            "codex",
            Some("gpt-5-codex"),
            false,
            10,
            40,
            0,
            0,
            25,
            Some(2.0),
            Some("table"),
        )
        .unwrap();
        let rows = db.usage_rows_since(0).unwrap();
        assert_eq!(rows[0].source, "provider_history");
        assert!(rows[0].workspace_id.is_none());
        assert_eq!(rows[0].reasoning_tokens, 25);
        assert_eq!(rows[0].cost_source.as_deref(), Some("table"));
    }

    #[test]
    fn provider_rows_batch_in_one_transaction() {
        let db = init_test_database();
        let make = |key: &str, output: i64| ProviderUsageCacheRow {
            import_key: key.to_string(),
            created_at: 1_800_000_000_000,
            thread_id: "opencode:session-1".into(),
            provider: "opencode".into(),
            model: Some("openai/gpt-5".into()),
            subagent: false,
            input_tokens: 10,
            output_tokens: output,
            cache_read_tokens: 0,
            cache_write_tokens: 0,
            reasoning_tokens: 0,
            cost_usd: Some(0.25),
            cost_source: Some("provider".into()),
            account_id: None,
        };
        let rows = [make("opencode:a", 2), make("opencode:b", 3)];
        assert_eq!(db.upsert_provider_usage_rows(&rows).unwrap(), 2);
        assert_eq!(db.usage_rows_since(0).unwrap().len(), 2);
        assert_eq!(db.upsert_provider_usage_rows(&rows).unwrap(), 0);
    }

    #[test]
    fn import_state_tracks_file_growth() {
        let db = init_test_database();
        assert!(db.usage_import_state("/tmp/a.jsonl").unwrap().is_none());
        db.set_usage_import_state("/tmp/a.jsonl", 111, 500, 500, 999)
            .unwrap();
        assert_eq!(
            db.usage_import_state("/tmp/a.jsonl").unwrap(),
            Some((111, 500, 500))
        );
        // Upsert, not a second row.
        db.set_usage_import_state("/tmp/a.jsonl", 222, 900, 900, 1000)
            .unwrap();
        assert_eq!(
            db.usage_import_state("/tmp/a.jsonl").unwrap(),
            Some((222, 900, 900))
        );
    }

    #[test]
    fn usage_rows_survive_deleting_their_chat_session() {
        let db = init_test_database();
        let now = 1_800_000_000_000i64;

        db.upsert_agent_chat_session("t1", "ws1", Some("/tmp"), "claude")
            .unwrap();
        db.insert_usage_row(
            now,
            "t1",
            Some("ws1"),
            "claude",
            Some("claude-opus-4-5"),
            false,
            10,
            10,
            0,
            0,
            0,
            Some(0.5),
            Some("table"),
        )
        .unwrap();

        db.delete_agent_chat_session("t1").unwrap();

        let rows = db.usage_rows_since(0).unwrap();
        assert_eq!(rows.len(), 1, "usage history must not cascade away");
        assert_eq!(rows[0].thread_id, "t1");
        assert_eq!(rows[0].cost_usd, Some(0.5));
    }

    /// A row for a thread that never had a session row is still valid —
    /// `workspace_id` is nullable and there is no foreign key.
    #[test]
    fn usage_row_accepts_a_null_workspace() {
        let db = init_test_database();
        db.insert_usage_row(
            1_800_000_000_000,
            "orphan",
            None,
            "opencode",
            None,
            false,
            1,
            1,
            0,
            0,
            0,
            None,
            None,
        )
        .unwrap();
        let rows = db.usage_rows_since(0).unwrap();
        assert_eq!(rows.len(), 1);
        assert!(rows[0].workspace_id.is_none());
    }

    #[test]
    fn settings_crud() {
        let db = init_test_database();

        // Get non-existent setting
        assert_eq!(db.get_setting("theme"), None);

        // Set and get
        db.set_setting("theme", "dark").unwrap();
        assert_eq!(db.get_setting("theme"), Some("dark".into()));

        // Update
        db.set_setting("theme", "light").unwrap();
        assert_eq!(db.get_setting("theme"), Some("light".into()));

        // Delete
        db.delete_setting("theme").unwrap();
        assert_eq!(db.get_setting("theme"), None);
    }

    #[test]
    fn backfill_null_permission_mode_migration() {
        let db = init_test_database();

        // Legacy rows: `upsert_agent_chat_session` never writes
        // permission_mode, so the column reads back NULL — exactly the
        // pre-column shape the migration backfills.
        db.upsert_agent_chat_session("t-claude", "ws", Some("/tmp"), "claude")
            .unwrap();
        db.upsert_agent_chat_session("t-codex", "ws", Some("/tmp"), "codex")
            .unwrap();
        db.upsert_agent_chat_session("t-opencode", "ws", Some("/tmp"), "opencode")
            .unwrap();
        // A claude row that already carries an explicit non-default mode
        // must survive the backfill untouched.
        db.upsert_agent_chat_session("t-claude-set", "ws", Some("/tmp"), "claude")
            .unwrap();
        db.update_agent_chat_session_config(
            "t-claude-set",
            &AgentChatSessionConfig {
                permission_mode: AgentChatSessionConfig::set("plan"),
                ..AgentChatSessionConfig::default()
            },
        )
        .unwrap();
        // v0.14.2 could also persist the other provider's Full-access
        // protocol value after a provider switch. These rows must be
        // canonicalized without touching unrelated explicit modes.
        db.upsert_agent_chat_session("t-codex-cross", "ws", Some("/tmp"), "codex")
            .unwrap();
        db.update_agent_chat_session_config(
            "t-codex-cross",
            &AgentChatSessionConfig {
                permission_mode: AgentChatSessionConfig::set("bypassPermissions"),
                ..AgentChatSessionConfig::default()
            },
        )
        .unwrap();
        db.upsert_agent_chat_session("t-claude-cross", "ws", Some("/tmp"), "claude")
            .unwrap();
        db.update_agent_chat_session_config(
            "t-claude-cross",
            &AgentChatSessionConfig {
                permission_mode: AgentChatSessionConfig::set("danger-full-access"),
                ..AgentChatSessionConfig::default()
            },
        )
        .unwrap();

        // Re-run the schema migrations (idempotent) to fire the backfill.
        {
            let conn = db.conn.lock().unwrap();
            create_schema(&conn).unwrap();
        }

        let mode = |thread: &str| db.get_agent_chat_session(thread).unwrap().permission_mode;
        assert_eq!(mode("t-claude").as_deref(), Some("bypassPermissions"));
        assert_eq!(mode("t-codex").as_deref(), Some("danger-full-access"));
        assert_eq!(mode("t-opencode"), None, "opencode rows stay NULL");
        assert_eq!(mode("t-codex-cross").as_deref(), Some("danger-full-access"));
        assert_eq!(mode("t-claude-cross").as_deref(), Some("bypassPermissions"));
        assert_eq!(
            mode("t-claude-set").as_deref(),
            Some("plan"),
            "rows with an explicit mode are untouched"
        );
    }

    #[test]
    fn get_all_settings() {
        let db = init_test_database();

        db.set_setting("a", "1").unwrap();
        db.set_setting("b", "2").unwrap();
        db.set_setting("c", "3").unwrap();

        let all = db.get_all_settings();
        assert_eq!(all.len(), 3);
        assert_eq!(all.get("a"), Some(&"1".into()));
        assert_eq!(all.get("b"), Some(&"2".into()));
        assert_eq!(all.get("c"), Some(&"3".into()));
    }

    #[test]
    fn ui_state_crud() {
        let db = init_test_database();

        assert_eq!(db.get_ui_state("sidebar_width"), None);

        db.set_ui_state("sidebar_width", "300").unwrap();
        assert_eq!(db.get_ui_state("sidebar_width"), Some("300".into()));

        // Upsert
        db.set_ui_state("sidebar_width", "250").unwrap();
        assert_eq!(db.get_ui_state("sidebar_width"), Some("250".into()));
    }

    #[test]
    fn recent_projects_crud() {
        let db = init_test_database();

        // Empty list
        assert_eq!(db.get_recent_projects(10).len(), 0);

        // Add projects
        db.add_recent_project("/home/user/project-a", "project-a")
            .unwrap();
        db.add_recent_project("/home/user/project-b", "project-b")
            .unwrap();

        let projects = db.get_recent_projects(10);
        assert_eq!(projects.len(), 2);

        // Both projects present
        let names: Vec<&str> = projects.iter().map(|p| p.name.as_str()).collect();
        assert!(names.contains(&"project-a"));
        assert!(names.contains(&"project-b"));

        // Upsert doesn't duplicate
        db.add_recent_project("/home/user/project-a", "project-a-renamed")
            .unwrap();
        let projects = db.get_recent_projects(10);
        assert_eq!(projects.len(), 2);
        // Name was updated
        assert!(projects.iter().any(|p| p.name == "project-a-renamed"));

        // Limit
        let projects = db.get_recent_projects(1);
        assert_eq!(projects.len(), 1);
    }

    #[test]
    fn mario_r2_migration_preserves_known_legacy_receipts_without_inventing_owners() {
        use mcp_connector::{NewMcpClient, NewMcpGrant};
        let db = init_test_database();
        db.mcp_register_client(
            NewMcpClient {
                id: "legacy-client".into(),
                name: "Untrusted name".into(),
                redirects: vec!["https://client.example/cb".into()],
                created_at: 0,
            },
            0,
        )
        .unwrap();
        let grant = |id: &str| NewMcpGrant {
            id: id.into(),
            client_id: "legacy-client".into(),
            token_hash: id.into(),
            redirect_uri: "https://client.example/cb".into(),
            resource: "https://mcp.example/mcp".into(),
            access: "full_access".into(),
            created_at: 1,
            expires_at: 3_600_001,
        };
        db.mcp_mint_grant(grant("legacy-active")).unwrap();
        let admit = |principal: &str, key: &str| {
            let a = db
                .admit_control_operation(
                    principal,
                    key,
                    "thread_interrupt",
                    "unchanged-payload-hash",
                    "original-epoch",
                    Some("synthetic-workspace"),
                    Some("synthetic-thread"),
                )
                .unwrap();
            db.update_control_operation(
                principal,
                &a.receipt.operation_id,
                "original-epoch",
                "succeeded",
                None,
                None,
                Some(&serde_json::json!({"reached_provider":true})),
                None,
            )
            .unwrap();
            db.control_operation(principal, &a.receipt.operation_id, "original-epoch")
                .unwrap()
                .unwrap()
        };
        let known = admit("mcp:legacy-active", "known-key");
        let lost = admit("mcp:lost-deleted-grant", "lost-key");
        create_schema(&db.conn.lock().unwrap()).unwrap();
        let recovered=db.control_operation_by_key("mcp-client:legacy-client","known-key","thread_interrupt","unchanged-payload-hash","later-epoch").unwrap()
            .expect("A retained grant's authenticated client mapping must preserve the exact existing receipt on upgrade");
        assert_eq!(
            serde_json::to_value(&recovered).unwrap(),
            serde_json::to_value(&known).unwrap()
        );
        assert!(db
            .control_operation(
                "mcp-client:legacy-client",
                &lost.operation_id,
                "later-epoch"
            )
            .unwrap()
            .is_none());
        assert_eq!(
            serde_json::to_value(
                db.control_operation("mcp:lost-deleted-grant", &lost.operation_id, "later-epoch")
                    .unwrap()
                    .unwrap()
            )
            .unwrap(),
            serde_json::to_value(&lost).unwrap()
        );
        db.mcp_mint_grant(grant("replacement")).unwrap();
        assert_eq!(
            serde_json::to_value(
                db.control_operation(
                    "mcp-client:legacy-client",
                    &known.operation_id,
                    "later-epoch"
                )
                .unwrap()
                .unwrap()
            )
            .unwrap(),
            serde_json::to_value(&known).unwrap()
        );
        // Never select one of two historical receipts with the same stable key.
        let stable = admit("mcp-client:legacy-client", "colliding-key");
        let collision = admit("mcp:replacement", "colliding-key");
        create_schema(&db.conn.lock().unwrap()).unwrap();
        assert_eq!(
            serde_json::to_value(
                db.control_operation(
                    "mcp-client:legacy-client",
                    &stable.operation_id,
                    "later-epoch"
                )
                .unwrap()
                .unwrap()
            )
            .unwrap(),
            serde_json::to_value(stable).unwrap()
        );
        assert!(db
            .control_operation(
                "mcp-client:legacy-client",
                &collision.operation_id,
                "later-epoch"
            )
            .unwrap()
            .is_none());
        assert!(db
            .control_operation("mcp:replacement", &collision.operation_id, "later-epoch")
            .unwrap()
            .is_some());
        let count: i64 = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT COUNT(*) FROM agent_control_operations", [], |r| {
                r.get(0)
            })
            .unwrap();
        assert_eq!(
            count, 4,
            "Migration must not drop or merge frozen historical receipts"
        );
    }

    #[test]
    fn mario_r5_v19_migration_preserves_approved_registration_metadata() {
        let db = init_test_database();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch("DROP TABLE agent_mcp_grants; DROP TABLE agent_mcp_clients;
                CREATE TABLE agent_mcp_clients(id TEXT PRIMARY KEY NOT NULL,name TEXT NOT NULL,redirects_json TEXT NOT NULL,created_at INTEGER NOT NULL);
                CREATE TABLE agent_mcp_grants(id TEXT PRIMARY KEY NOT NULL,client_id TEXT NOT NULL REFERENCES agent_mcp_clients(id) ON DELETE CASCADE,token_hash TEXT UNIQUE NOT NULL,redirect_uri TEXT NOT NULL,resource TEXT NOT NULL,access TEXT NOT NULL,created_at INTEGER NOT NULL,expires_at INTEGER NOT NULL,revoked INTEGER NOT NULL DEFAULT 0);
                UPDATE schema_version SET version=19;
                INSERT INTO agent_mcp_clients VALUES('cached-v19','Original untrusted name','[\"https://client.example/cb\"]',0);
                INSERT INTO agent_mcp_clients VALUES('anonymous-v19','Unapproved','[\"https://client.example/cb\"]',0);
                INSERT INTO agent_mcp_grants VALUES('expired-v19','cached-v19','synthetic-hash','https://client.example/cb','https://mcp.example/mcp','read_only',1,3600001,0);").unwrap();
            create_schema(&conn).unwrap();
            create_schema(&conn).unwrap();
        }
        db.mcp_prune_clients(3_600_002, &[]).unwrap();
        let cached = db.mcp_client("cached-v19").unwrap().expect("Upgrading v19 must preserve approved cached registrations before pruning expired grants");
        assert_eq!(cached.name, "Original untrusted name");
        assert_eq!(cached.redirects, vec!["https://client.example/cb"]);
        assert!(db.mcp_client("anonymous-v19").unwrap().is_none());
        assert!(db.mcp_list_grants(3_600_002).unwrap().is_empty());
        db.mcp_prune_clients(1 + 7 * 86_400_000, &[]).unwrap();
        assert!(db.mcp_client("cached-v19").unwrap().is_none(),"Migration must use the historical approval timestamp, not extend retention on every restart");
    }

    #[test]
    fn mario_r5_fresh_v18_initialization_and_restart_do_not_duplicate_columns() {
        let db = init_test_database();
        let conn = db.conn.lock().unwrap();
        conn.execute_batch("DROP TABLE agent_mcp_grants; DROP TABLE agent_mcp_clients; DROP TABLE agent_mcp_config; UPDATE schema_version SET version=18;").unwrap();
        create_schema(&conn).unwrap();
        create_schema(&conn).unwrap();
        let columns:i64=conn.query_row("SELECT COUNT(*) FROM pragma_table_info('agent_mcp_clients') WHERE name='approved_at'",[],|r|r.get(0)).unwrap();
        assert_eq!(
            columns, 1,
            "Fresh schema creation and upgrade must share one approved registration marker"
        );
        let version: u32 = conn
            .query_row("SELECT version FROM schema_version", [], |r| r.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }
    #[test]
    fn schema_version_set() {
        let db = init_test_database();
        let conn = db.conn.lock().unwrap();
        let version: u32 = conn
            .query_row("SELECT version FROM schema_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
    }

    #[test]
    fn schema_v14_upgrade_creates_new_tables_and_advances_to_current() {
        let db = init_test_database();
        let conn = db.conn.lock().unwrap();
        conn.execute_batch(
            "DROP TABLE agent_chat_turn_checkpoints;
             DROP TABLE agent_chat_handoff_summaries;
             UPDATE schema_version SET version = 14;",
        )
        .unwrap();

        create_schema(&conn).unwrap();

        let version: u32 = conn
            .query_row("SELECT version FROM schema_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        // v15 added turn checkpoints, v16 the handoff summary cache; both are
        // plain `CREATE ... IF NOT EXISTS`, so one upgrade pass restores both.
        for table in ["agent_chat_turn_checkpoints", "agent_chat_handoff_summaries"] {
            let table_count: i64 = conn
                .query_row(
                    "SELECT COUNT(*) FROM sqlite_master
                     WHERE type = 'table' AND name = ?1",
                    [table],
                    |row| row.get(0),
                )
                .unwrap();
            assert_eq!(table_count, 1, "{table} should be recreated");
        }
    }

    // ── Settings Persistence ──

    #[test]
    fn settings_default_returns_none() {
        let db = init_test_database();
        // Non-existent settings return None (app should use defaults)
        assert_eq!(db.get_setting("nonexistent_key"), None);
        assert_eq!(db.get_setting("theme"), None);
        assert_eq!(db.get_setting("notification_sound_enabled"), None);
    }

    #[test]
    fn settings_multiple_independent() {
        let db = init_test_database();

        db.set_setting("theme", "dark").unwrap();
        db.set_setting("font_size", "14").unwrap();
        db.set_setting("ai_enabled", "true").unwrap();

        // Each setting is independent
        assert_eq!(db.get_setting("theme"), Some("dark".into()));
        assert_eq!(db.get_setting("font_size"), Some("14".into()));
        assert_eq!(db.get_setting("ai_enabled"), Some("true".into()));

        // Deleting one doesn't affect others
        db.delete_setting("font_size").unwrap();
        assert_eq!(db.get_setting("theme"), Some("dark".into()));
        assert_eq!(db.get_setting("font_size"), None);
        assert_eq!(db.get_setting("ai_enabled"), Some("true".into()));

        // get_all_settings reflects deletions
        let all = db.get_all_settings();
        assert_eq!(all.len(), 2);
        assert!(!all.contains_key("font_size"));
    }

    #[test]
    fn settings_delete_nonexistent_is_ok() {
        let db = init_test_database();
        // Deleting a non-existent key should not error
        assert!(db.delete_setting("does_not_exist").is_ok());
    }

    #[test]
    fn settings_empty_and_special_values() {
        let db = init_test_database();

        // Empty string value
        db.set_setting("empty", "").unwrap();
        assert_eq!(db.get_setting("empty"), Some("".into()));

        // Value with special characters
        db.set_setting("special", "hello \"world\" 'test' \n\t")
            .unwrap();
        assert_eq!(
            db.get_setting("special"),
            Some("hello \"world\" 'test' \n\t".into())
        );

        // Long value
        let long_val = "x".repeat(10_000);
        db.set_setting("long", &long_val).unwrap();
        assert_eq!(db.get_setting("long"), Some(long_val));
    }

    // ── UI State Persistence ──

    #[test]
    fn ui_state_collapse_states() {
        let db = init_test_database();

        // Save collapse states for multiple project groups
        db.set_ui_state("collapsed:project:/home/user/project-a", "true")
            .unwrap();
        db.set_ui_state("collapsed:project:/home/user/project-b", "false")
            .unwrap();

        assert_eq!(
            db.get_ui_state("collapsed:project:/home/user/project-a"),
            Some("true".into())
        );
        assert_eq!(
            db.get_ui_state("collapsed:project:/home/user/project-b"),
            Some("false".into())
        );
        assert_eq!(
            db.get_ui_state("collapsed:project:/home/user/project-c"),
            None
        );
    }

    #[test]
    fn ui_state_right_panel_width() {
        let db = init_test_database();

        db.set_ui_state("right_panel_width", "350").unwrap();
        assert_eq!(db.get_ui_state("right_panel_width"), Some("350".into()));

        // Update width
        db.set_ui_state("right_panel_width", "280").unwrap();
        assert_eq!(db.get_ui_state("right_panel_width"), Some("280".into()));
    }

    #[test]
    fn ui_state_active_workspace() {
        let db = init_test_database();

        db.set_ui_state("active_workspace", "workspace-abc123")
            .unwrap();
        assert_eq!(
            db.get_ui_state("active_workspace"),
            Some("workspace-abc123".into())
        );

        // Switch workspace
        db.set_ui_state("active_workspace", "workspace-def456")
            .unwrap();
        assert_eq!(
            db.get_ui_state("active_workspace"),
            Some("workspace-def456".into())
        );
    }

    #[test]
    fn ui_state_window_dimensions() {
        let db = init_test_database();

        db.set_ui_state("window_width", "1920").unwrap();
        db.set_ui_state("window_height", "1080").unwrap();
        db.set_ui_state("window_x", "100").unwrap();
        db.set_ui_state("window_y", "50").unwrap();

        assert_eq!(db.get_ui_state("window_width"), Some("1920".into()));
        assert_eq!(db.get_ui_state("window_height"), Some("1080".into()));
        assert_eq!(db.get_ui_state("window_x"), Some("100".into()));
        assert_eq!(db.get_ui_state("window_y"), Some("50".into()));

        // Update dimensions (window resized)
        db.set_ui_state("window_width", "2560").unwrap();
        db.set_ui_state("window_height", "1440").unwrap();
        assert_eq!(db.get_ui_state("window_width"), Some("2560".into()));
        assert_eq!(db.get_ui_state("window_height"), Some("1440".into()));
    }

    #[test]
    fn ui_state_overwrite_existing() {
        let db = init_test_database();

        db.set_ui_state("key", "value1").unwrap();
        assert_eq!(db.get_ui_state("key"), Some("value1".into()));

        db.set_ui_state("key", "value2").unwrap();
        assert_eq!(db.get_ui_state("key"), Some("value2".into()));

        db.set_ui_state("key", "value3").unwrap();
        assert_eq!(db.get_ui_state("key"), Some("value3".into()));
    }

    // ── Recent Projects ──

    #[test]
    fn recent_projects_ordering() {
        let db = init_test_database();

        // Add 5 projects with explicit timestamps via raw SQL to control ordering
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO recent_projects (user_id, path, name, last_opened_at) VALUES ('local', '/p1', 'p1', '2025-01-01')",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO recent_projects (user_id, path, name, last_opened_at) VALUES ('local', '/p2', 'p2', '2025-01-03')",
                [],
            ).unwrap();
            conn.execute(
                "INSERT INTO recent_projects (user_id, path, name, last_opened_at) VALUES ('local', '/p3', 'p3', '2025-01-02')",
                [],
            ).unwrap();
        }

        let projects = db.get_recent_projects(10);
        assert_eq!(projects.len(), 3);
        // Most recent first
        assert_eq!(projects[0].name, "p2"); // 2025-01-03
        assert_eq!(projects[1].name, "p3"); // 2025-01-02
        assert_eq!(projects[2].name, "p1"); // 2025-01-01
    }

    #[test]
    fn recent_projects_many() {
        let db = init_test_database();

        // Add 20 projects
        for i in 0..20 {
            db.add_recent_project(
                &format!("/home/user/project-{i:02}"),
                &format!("project-{i:02}"),
            )
            .unwrap();
        }

        let all = db.get_recent_projects(100);
        assert_eq!(all.len(), 20);

        // Limit works
        let limited = db.get_recent_projects(5);
        assert_eq!(limited.len(), 5);

        // All unique paths
        let paths: std::collections::HashSet<&str> = all.iter().map(|p| p.path.as_str()).collect();
        assert_eq!(paths.len(), 20);
    }

    // ── Integration / Lifecycle ──

    #[cfg(unix)]
    #[test]
    fn database_storage_tightens_existing_and_new_files() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let old_dir = dir.path().join("existing");
        std::fs::create_dir(&old_dir).unwrap();
        let old_db = old_dir.join("codemux.db");
        for suffix in ["", "-wal", "-shm"] {
            let path = std::path::PathBuf::from(format!("{}{suffix}", old_db.display()));
            std::fs::write(&path, b"existing private data").unwrap();
            std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o644)).unwrap();
        }
        std::fs::set_permissions(&old_dir, std::fs::Permissions::from_mode(0o755)).unwrap();

        ensure_private_database_storage(&old_db).unwrap();
        assert_eq!(std::fs::metadata(&old_dir).unwrap().permissions().mode() & 0o777, 0o700);
        for suffix in ["", "-wal", "-shm"] {
            let path = std::path::PathBuf::from(format!("{}{suffix}", old_db.display()));
            assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
        }

        let new_db = dir.path().join("new").join("codemux.db");
        ensure_private_database_storage(&new_db).unwrap();
        let conn = open_connection(&new_db).unwrap();
        create_schema(&conn).unwrap();
        ensure_private_database_storage(&new_db).unwrap();
        assert_eq!(
            std::fs::metadata(new_db.parent().unwrap()).unwrap().permissions().mode() & 0o777,
            0o700
        );
        assert_eq!(std::fs::metadata(&new_db).unwrap().permissions().mode() & 0o777, 0o600);
        for suffix in ["-wal", "-shm"] {
            let path = std::path::PathBuf::from(format!("{}{suffix}", new_db.display()));
            if path.exists() {
                assert_eq!(std::fs::metadata(path).unwrap().permissions().mode() & 0o777, 0o600);
            }
        }
    }

    #[cfg(unix)]
    #[test]
    fn database_storage_rejects_symlinks() {
        let dir = tempfile::tempdir().unwrap();
        let real_dir = dir.path().join("real");
        std::fs::create_dir(&real_dir).unwrap();
        let linked_dir = dir.path().join("linked");
        std::os::unix::fs::symlink(&real_dir, &linked_dir).unwrap();
        assert!(ensure_private_database_storage(&linked_dir.join("codemux.db")).is_err());

        let real_db = real_dir.join("real.db");
        std::fs::write(&real_db, b"unrelated data").unwrap();
        std::os::unix::fs::symlink(&real_db, real_dir.join("codemux.db")).unwrap();
        assert!(ensure_private_database_storage(&real_dir.join("codemux.db")).is_err());
        assert_eq!(std::fs::read(&real_db).unwrap(), b"unrelated data");
    }

    #[test]
    fn auth_token_saves_mark_legacy_import_handled() {
        for account_id in [None, Some("account-1")] {
            let db = init_test_database();
            match account_id {
                Some(_) => db
                    .save_auth_token_for_account(b"cached session")
                    .unwrap(),
                None => db.save_auth_token(b"cached session").unwrap(),
            }
            let conn = db.conn.lock().unwrap();
            let handled: bool = conn
                .query_row(
                    "SELECT EXISTS(SELECT 1 FROM legacy_auth_token_import WHERE id = 1)",
                    [],
                    |row| row.get(0),
                )
                .unwrap();
            assert!(handled);
        }
    }

    #[test]
    fn clearing_auth_token_reports_database_write_failure() {
        let db = init_test_database();
        db.save_auth_token(b"cached session").unwrap();
        db.conn.lock().unwrap().execute_batch("PRAGMA query_only=ON").unwrap();

        assert!(db.clear_auth_token().is_err());
        assert_eq!(db.load_auth_token().as_deref(), Some(&b"cached session"[..]));
    }

    #[test]
    fn legacy_auth_token_cannot_return_after_sign_out() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("codemux.db");
        let old_path = dir.path().join("auth-token.enc");
        std::fs::write(&old_path, b"legacy session").unwrap();

        {
            let conn = open_connection(&db_path).unwrap();
            create_schema(&conn).unwrap();
            let db = DatabaseStore::from_connection(conn);
            db.migrate_legacy_auth_token(&old_path).unwrap();
            assert_eq!(db.load_auth_token().as_deref(), Some(&b"legacy session"[..]));
            assert!(!old_path.exists());
            db.clear_auth_token().unwrap();
            assert!(db.load_auth_token().is_none());
        }

        // Simulate a leftover or recreated legacy file on the next startup.
        std::fs::write(&old_path, b"legacy session").unwrap();
        let conn = open_connection(&db_path).unwrap();
        create_schema(&conn).unwrap();
        let db = DatabaseStore::from_connection(conn);
        db.migrate_legacy_auth_token(&old_path).unwrap();
        assert!(db.load_auth_token().is_none());
        assert!(!old_path.exists());
    }

    #[test]
    fn in_memory_fallback_does_not_consume_the_legacy_token() {
        let dir = tempfile::tempdir().unwrap();
        let old_path = dir.path().join("auth-token.enc");
        std::fs::write(&old_path, b"legacy session").unwrap();

        let fallback = DatabaseStore::new_in_memory();
        assert!(fallback.migrate_legacy_auth_token(&old_path).is_err());
        assert_eq!(std::fs::read(&old_path).unwrap(), b"legacy session");
        assert!(fallback.load_auth_token().is_none());
    }

    #[cfg(unix)]
    #[test]
    fn legacy_auth_token_is_private_before_import() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().unwrap();
        let old_dir = dir.path().join("codemux");
        std::fs::create_dir(&old_dir).unwrap();
        let old_path = old_dir.join("auth-token.enc");
        std::fs::write(&old_path, b"legacy session").unwrap();
        std::fs::set_permissions(&old_dir, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::set_permissions(&old_path, std::fs::Permissions::from_mode(0o644)).unwrap();

        assert!(ensure_private_legacy_auth_token_file(&old_path).unwrap());
        assert_eq!(std::fs::metadata(&old_dir).unwrap().permissions().mode() & 0o777, 0o700);
        assert_eq!(std::fs::metadata(&old_path).unwrap().permissions().mode() & 0o777, 0o600);

        let link = old_dir.join("linked-token");
        std::os::unix::fs::symlink(&old_path, &link).unwrap();
        assert!(ensure_private_legacy_auth_token_file(&link).is_err());
    }

    #[test]
    fn lifecycle_file_persistence() {
        // Test that data survives closing and reopening the database
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("test.db");

        // Phase 1: Create DB and write data
        {
            let conn = open_connection(&db_path).unwrap();
            create_schema(&conn).unwrap();
            let db = DatabaseStore::from_connection(conn);

            db.set_setting("theme", "dark").unwrap();
            db.set_ui_state("window_width", "1920").unwrap();
            db.add_recent_project("/home/user/myapp", "myapp").unwrap();
        }
        // Connection dropped here

        // Phase 2: Reopen DB and verify data survived
        {
            let conn = open_connection(&db_path).unwrap();
            create_schema(&conn).unwrap(); // Should be idempotent
            let db = DatabaseStore::from_connection(conn);

            assert_eq!(db.get_setting("theme"), Some("dark".into()));
            assert_eq!(db.get_ui_state("window_width"), Some("1920".into()));

            let projects = db.get_recent_projects(10);
            assert_eq!(projects.len(), 1);
            assert_eq!(projects[0].name, "myapp");
        }
    }

    #[test]
    fn file_connection_sets_wal_full_sync_and_busy_timeout() {
        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("pragmas.db");
        let conn = open_connection(&db_path).unwrap();
        let journal: String = conn
            .query_row("PRAGMA journal_mode", [], |row| row.get(0))
            .unwrap();
        assert_eq!(journal, "wal");
        // FULL keeps committed transcript and selection writes durable.
        let synchronous: i64 = conn
            .query_row("PRAGMA synchronous", [], |row| row.get(0))
            .unwrap();
        assert_eq!(synchronous, 2);
        let busy_timeout: i64 = conn
            .query_row("PRAGMA busy_timeout", [], |row| row.get(0))
            .unwrap();
        assert_eq!(busy_timeout, 5000);
        let foreign_keys: i64 = conn
            .query_row("PRAGMA foreign_keys", [], |row| row.get(0))
            .unwrap();
        assert_eq!(foreign_keys, 1);
    }

    #[test]
    fn schema_creation_is_idempotent() {
        // Running create_schema multiple times should not error or lose data
        let conn = Connection::open_in_memory().unwrap();
        conn.execute_batch("PRAGMA foreign_keys=ON;").unwrap();

        create_schema(&conn).unwrap();

        // Insert data
        conn.execute(
            "INSERT INTO settings (user_id, key, value) VALUES ('local', 'test', 'hello')",
            [],
        )
        .unwrap();

        // Run schema creation again
        create_schema(&conn).unwrap();

        // Data preserved
        let val: String = conn
            .query_row("SELECT value FROM settings WHERE key = 'test'", [], |row| {
                row.get(0)
            })
            .unwrap();
        assert_eq!(val, "hello");
    }

    #[test]
    fn concurrent_access() {
        use std::sync::Arc;
        use std::thread;

        let db = Arc::new(init_test_database());
        let mut handles = vec![];

        // Spawn 10 threads that each write and read settings
        for i in 0..10 {
            let db = Arc::clone(&db);
            handles.push(thread::spawn(move || {
                let key = format!("thread_{i}");
                let value = format!("value_{i}");
                db.set_setting(&key, &value).unwrap();
                let read = db.get_setting(&key);
                assert_eq!(read, Some(value));
            }));
        }

        for handle in handles {
            handle.join().unwrap();
        }

        // All 10 settings should exist
        let all = db.get_all_settings();
        assert_eq!(all.len(), 10);
        for i in 0..10 {
            assert_eq!(all.get(&format!("thread_{i}")), Some(&format!("value_{i}")));
        }
    }

    #[test]
    fn concurrent_ui_state_access() {
        use std::sync::Arc;
        use std::thread;

        let db = Arc::new(init_test_database());
        let mut handles = vec![];

        // Multiple threads updating the same key
        for i in 0..20 {
            let db = Arc::clone(&db);
            handles.push(thread::spawn(move || {
                db.set_ui_state("counter", &i.to_string()).unwrap();
            }));
        }

        for handle in handles {
            handle.join().unwrap();
        }

        // Key should exist with some value (last writer wins)
        let val = db.get_ui_state("counter");
        assert!(val.is_some());
        let num: i32 = val.unwrap().parse().unwrap();
        assert!((0..20).contains(&num));
    }

    // ── E2E Wiring Tests ──

    #[test]
    fn wiring_settings_roundtrip() {
        // Simulates: settings panel writes → SQLite → app startup reads
        let db = init_test_database();

        // 1. "Settings panel" saves values (what dbSetSetting does)
        db.set_setting("notification_sound_enabled", "true")
            .unwrap();
        db.set_setting("ai_commit_message_enabled", "false")
            .unwrap();
        db.set_setting("ai_resolver_strategy", "smart_merge")
            .unwrap();
        db.set_setting("ai_commit_message_model", "claude-sonnet-4-20250514")
            .unwrap();

        // 2. "App startup" loads all settings (what dbGetAllSettings does)
        let all = db.get_all_settings();

        // 3. Apply each setting to app state (what use-app-state-init.ts does)
        assert_eq!(all.get("notification_sound_enabled"), Some(&"true".into()));
        assert_eq!(all.get("ai_commit_message_enabled"), Some(&"false".into()));
        assert_eq!(all.get("ai_resolver_strategy"), Some(&"smart_merge".into()));
        assert_eq!(
            all.get("ai_commit_message_model"),
            Some(&"claude-sonnet-4-20250514".into())
        );

        // 4. Individual get also works (for targeted reads)
        assert_eq!(
            db.get_setting("notification_sound_enabled"),
            Some("true".into())
        );

        // 5. Settings not in DB return None → app uses defaults
        assert_eq!(db.get_setting("theme_preset"), None);
    }

    #[test]
    fn wiring_workspace_state_roundtrip() {
        // Simulates: activate_workspace writes → SQLite → app restart reads
        let db = init_test_database();

        // 1. "activate_workspace" saves active workspace ID
        db.set_ui_state("active_workspace", "workspace-abc123")
            .unwrap();

        // 2. Also save collapse states for sidebar project groups
        db.set_ui_state("collapsed:project:/home/user/codemux", "true")
            .unwrap();
        db.set_ui_state("collapsed:project:/home/user/other", "false")
            .unwrap();

        // 3. Save window dimensions
        db.set_ui_state("window_width", "1920").unwrap();
        db.set_ui_state("window_height", "1080").unwrap();

        // 4. Save right panel width
        db.set_ui_state("right_panel_width", "320").unwrap();

        // 5. "App restart" reads everything back
        assert_eq!(
            db.get_ui_state("active_workspace"),
            Some("workspace-abc123".into())
        );
        assert_eq!(
            db.get_ui_state("collapsed:project:/home/user/codemux"),
            Some("true".into())
        );
        assert_eq!(
            db.get_ui_state("collapsed:project:/home/user/other"),
            Some("false".into())
        );
        assert_eq!(db.get_ui_state("window_width"), Some("1920".into()));
        assert_eq!(db.get_ui_state("window_height"), Some("1080".into()));
        assert_eq!(db.get_ui_state("right_panel_width"), Some("320".into()));

        // 6. Switch workspace → update
        db.set_ui_state("active_workspace", "workspace-def456")
            .unwrap();
        assert_eq!(
            db.get_ui_state("active_workspace"),
            Some("workspace-def456".into())
        );
    }

    #[test]
    fn corruption_resilience() {
        use std::io::Write;

        let dir = tempfile::tempdir().unwrap();
        let db_path = dir.path().join("corrupt_test.db");

        // Phase 1: Create DB and write data
        {
            let conn = open_connection(&db_path).unwrap();
            create_schema(&conn).unwrap();
            let db = DatabaseStore::from_connection(conn);
            db.set_setting("important", "data").unwrap();
            db.set_ui_state("window_width", "1920").unwrap();
        }

        // Phase 2: Corrupt the file (truncate to 0 bytes)
        {
            let mut file = std::fs::OpenOptions::new()
                .write(true)
                .truncate(true)
                .open(&db_path)
                .unwrap();
            file.write_all(b"").unwrap();
        }

        // Phase 3: Attempt to reopen — should not panic
        // SQLite will see it's not a valid DB and either:
        // a) Open successfully but fail on schema operations
        // b) Return an error on open
        // Either way, new_in_memory() fallback should work
        let result = open_connection(&db_path);
        match result {
            Ok(conn) => {
                // Connection opened but DB is empty/corrupt
                // create_schema may fail or succeed (SQLite may recreate from scratch)
                let schema_result = create_schema(&conn);
                if schema_result.is_ok() {
                    // Fresh DB was created — old data is gone but app works
                    let db = DatabaseStore::from_connection(conn);
                    assert_eq!(db.get_setting("important"), None); // Data lost, but no crash
                    db.set_setting("new_key", "works").unwrap(); // Can still write
                    assert_eq!(db.get_setting("new_key"), Some("works".into()));
                }
                // If schema_result failed, that's also acceptable — init_database
                // would fall back to new_in_memory() in the real app
            }
            Err(_) => {
                // Connection failed — the app's init_database fallback handles this
                let fallback = DatabaseStore::new_in_memory();
                fallback.set_setting("recovery", "works").unwrap();
                assert_eq!(fallback.get_setting("recovery"), Some("works".into()));
            }
        }
    }

    #[test]
    fn large_data_values() {
        let db = init_test_database();

        // 10KB setting value (like serialized layout state)
        let large_json = format!(
            r#"{{"workspaces":[{}]}}"#,
            (0..100)
                .map(|i| format!(r#"{{"id":"ws-{i}","title":"Workspace {i}","cwd":"/home/user/project-{i}","tabs":[{{"id":"tab-{i}","kind":"terminal"}}]}}"#))
                .collect::<Vec<_>>()
                .join(",")
        );
        assert!(
            large_json.len() > 10_000,
            "Test value should be >10KB, got {} bytes",
            large_json.len()
        );

        db.set_setting("layout_state", &large_json).unwrap();
        let read_back = db.get_setting("layout_state");
        assert_eq!(read_back, Some(large_json.clone()));

        // 10KB ui_state value
        db.set_ui_state("scrollback_buffer", &large_json).unwrap();
        assert_eq!(
            db.get_ui_state("scrollback_buffer"),
            Some(large_json.clone())
        );

        // 50KB value
        let huge = "x".repeat(50_000);
        db.set_setting("comm_log", &huge).unwrap();
        assert_eq!(db.get_setting("comm_log"), Some(huge));

        // Multiple large values don't interfere
        let large_a = "a".repeat(10_000);
        let large_b = "b".repeat(10_000);
        db.set_setting("large_a", &large_a).unwrap();
        db.set_setting("large_b", &large_b).unwrap();
        assert_eq!(db.get_setting("large_a"), Some(large_a));
        assert_eq!(db.get_setting("large_b"), Some(large_b));
    }

    #[test]
    fn project_scripts_roundtrip() {
        let db = init_test_database();
        let scripts = ProjectScripts {
            setup: vec!["npm install".into(), "cp .env.example .env".into()],
            teardown: vec!["docker compose down".into()],
            run: Some("npm run dev".into()),
            ..Default::default()
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_str().unwrap();
        db.set_project_scripts(path, &scripts).unwrap();
        let loaded = db
            .get_project_scripts(path)
            .expect("scripts should exist");
        assert_eq!(loaded.setup, vec!["npm install", "cp .env.example .env"]);
        assert_eq!(loaded.teardown, vec!["docker compose down"]);
        assert_eq!(loaded.run, Some("npm run dev".into()));
    }

    #[test]
    fn project_scripts_missing_returns_none() {
        let db = init_test_database();
        assert!(db.get_project_scripts("/nonexistent").is_none());
    }

    #[test]
    fn project_scripts_update() {
        let db = init_test_database();
        let scripts = ProjectScripts {
            setup: vec!["npm install".into()],
            teardown: vec![],
            run: None,
            ..Default::default()
        };
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().to_str().unwrap();
        db.set_project_scripts(path, &scripts).unwrap();

        let updated = ProjectScripts {
            setup: vec!["yarn install".into()],
            teardown: vec!["echo bye".into()],
            run: Some("yarn dev".into()),
            ..Default::default()
        };
        db.set_project_scripts(path, &updated).unwrap();

        let loaded = db.get_project_scripts(path).unwrap();
        assert_eq!(loaded.setup, vec!["yarn install"]);
        assert_eq!(loaded.teardown, vec!["echo bye"]);
        assert_eq!(loaded.run, Some("yarn dev".into()));
    }

    // ── Agent Chat Sessions ──

    #[test]
    fn agent_chat_sessions_upsert_and_fetch() {
        let db = init_test_database();
        db.upsert_agent_chat_session("thread-1", "ws-1", Some("/tmp/proj"), "claude")
        .unwrap();

        let rec = db
            .get_agent_chat_session("thread-1")
            .expect("row should exist");
        assert_eq!(rec.thread_id, "thread-1");
        assert_eq!(rec.workspace_id, "ws-1");
        assert_eq!(rec.cwd.as_deref(), Some("/tmp/proj"));
        assert_eq!(rec.provider, "claude");
        assert_eq!(rec.title, None);
        assert_eq!(rec.sdk_session_id, None);
    }

    // ── agent_chat_checkpoints (issue #80) ──

    fn sample_checkpoint(thread_id: &str) -> AgentChatCheckpointRecord {
        AgentChatCheckpointRecord {
            thread_id: thread_id.to_string(),
            workspace_id: "ws-1".to_string(),
            repo_path: "/tmp/repo".to_string(),
            ref_name: format!("refs/codemux/checkpoints/{thread_id}"),
            snapshot_commit: "a".repeat(40),
            head_commit: "b".repeat(40),
            branch: Some("main".to_string()),
            created_at: String::new(), // assigned by SQLite on insert
        }
    }

    #[test]
    fn agent_chat_checkpoint_upsert_and_fetch() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t1", "ws-1", Some("/tmp/repo"), "claude")
            .unwrap();
        db.upsert_agent_chat_checkpoint(&sample_checkpoint("t1"))
            .unwrap();

        let rec = db.get_agent_chat_checkpoint("t1").expect("row exists");
        assert_eq!(rec.thread_id, "t1");
        assert_eq!(rec.workspace_id, "ws-1");
        assert_eq!(rec.repo_path, "/tmp/repo");
        assert_eq!(rec.ref_name, "refs/codemux/checkpoints/t1");
        assert_eq!(rec.snapshot_commit, "a".repeat(40));
        assert_eq!(rec.head_commit, "b".repeat(40));
        assert_eq!(rec.branch.as_deref(), Some("main"));
        assert!(!rec.created_at.is_empty(), "created_at assigned by SQLite");

        // Replace-on-conflict: a fresh checkpoint for the same thread
        // overwrites the previous one wholesale.
        let mut updated = sample_checkpoint("t1");
        updated.snapshot_commit = "c".repeat(40);
        updated.branch = None;
        db.upsert_agent_chat_checkpoint(&updated).unwrap();
        let rec = db.get_agent_chat_checkpoint("t1").unwrap();
        assert_eq!(rec.snapshot_commit, "c".repeat(40));
        assert_eq!(rec.branch, None);

        assert!(db.get_agent_chat_checkpoint("missing").is_none());
    }

    #[test]
    fn agent_chat_checkpoint_cascades_with_session_delete() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t1", "ws-1", None, "claude")
            .unwrap();
        db.upsert_agent_chat_checkpoint(&sample_checkpoint("t1"))
            .unwrap();
        assert!(db.get_agent_chat_checkpoint("t1").is_some());

        db.delete_agent_chat_session("t1").unwrap();
        assert!(
            db.get_agent_chat_checkpoint("t1").is_none(),
            "checkpoint row should cascade-delete with the session"
        );
    }

    #[test]
    fn agent_chat_checkpoint_delete_by_pruned_refs_is_repo_scoped() {
        let db = init_test_database();
        for (thread, repo) in [("t1", "/repo/a"), ("t2", "/repo/b")] {
            db.upsert_agent_chat_session(thread, "ws-1", Some(repo), "claude")
                .unwrap();
            let mut cp = sample_checkpoint(thread);
            cp.repo_path = repo.to_string();
            // Same ref name in both repos — the prune delete must only
            // hit the matching repo's row.
            cp.ref_name = "refs/codemux/checkpoints/shared".to_string();
            db.upsert_agent_chat_checkpoint(&cp).unwrap();
        }

        db.delete_agent_chat_checkpoints_by_refs(
            "/repo/a",
            &["refs/codemux/checkpoints/shared".to_string()],
        )
        .unwrap();
        assert!(
            db.get_agent_chat_checkpoint("t1").is_none(),
            "pruned row gone"
        );
        assert!(
            db.get_agent_chat_checkpoint("t2").is_some(),
            "other repo's row untouched"
        );

        // Empty list is a no-op.
        db.delete_agent_chat_checkpoints_by_refs("/repo/b", &[])
            .unwrap();
        assert!(db.get_agent_chat_checkpoint("t2").is_some());
    }

    #[test]
    fn agent_chat_sessions_upsert_on_conflict_clears_cross_provider_cursor() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws-1", Some("/a"), "claude")
            .unwrap();
        db.set_agent_chat_title("t", "Original title").unwrap();
        db.set_agent_chat_sdk_session_id("t", "sdk-uuid-xyz")
            .unwrap();

        // A same-provider restart keeps the provider-native cursor.
        db.upsert_agent_chat_session("t", "ws-1", Some("/a"), "claude")
            .unwrap();
        assert_eq!(
            db.get_agent_chat_session("t")
                .unwrap()
                .sdk_session_id
                .as_deref(),
            Some("sdk-uuid-xyz")
        );

        // Re-upsert with a different provider — the row and its
        // human-facing identity survive, but the Claude-native resume
        // cursor must not be handed to Codex.
        db.upsert_agent_chat_session("t", "ws-1", Some("/a"), "codex")
            .unwrap();

        let rec = db.get_agent_chat_session("t").unwrap();
        assert_eq!(rec.provider, "codex");
        assert_eq!(rec.title.as_deref(), Some("Original title"));
        assert_eq!(rec.sdk_session_id, None);
    }

    #[test]
    fn agent_chat_sessions_set_sdk_session_id() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws-1", None, "claude")
            .unwrap();
        assert!(db
            .get_agent_chat_session("t")
            .unwrap()
            .sdk_session_id
            .is_none());

        db.set_agent_chat_sdk_session_id("t", "sdk-uuid-abc")
            .unwrap();
        assert_eq!(
            db.get_agent_chat_session("t")
                .unwrap()
                .sdk_session_id
                .as_deref(),
            Some("sdk-uuid-abc")
        );
    }

    #[test]
    fn codex_catalog_key_follows_and_clears_with_native_session() {
        let db = init_test_database();
        let key = "a".repeat(64);
        db.upsert_agent_chat_session("old", "ws-1", Some("/repo"), "codex")
            .unwrap();
        db.set_agent_chat_native_cursor("old", "native-1", Some(&key))
            .unwrap();
        db.upsert_agent_chat_session("new", "ws-1", Some("/repo"), "codex")
            .unwrap();
        db.migrate_agent_chat_session("old", "new").unwrap();
        let record = db.get_agent_chat_session("new").unwrap();
        assert_eq!(record.sdk_session_id.as_deref(), Some("native-1"));
        assert_eq!(record.codex_tool_catalog_key.as_deref(), Some(key.as_str()));

        db.clear_agent_chat_sdk_session_id("new").unwrap();
        let record = db.get_agent_chat_session("new").unwrap();
        assert!(record.sdk_session_id.is_none());
        assert!(record.codex_tool_catalog_key.is_none());

        db.set_agent_chat_native_cursor("new", "native-2", Some(&key))
            .unwrap();
        db.upsert_agent_chat_session("new", "ws-1", Some("/repo"), "claude")
            .unwrap();
        let record = db.get_agent_chat_session("new").unwrap();
        assert!(record.sdk_session_id.is_none());
        assert!(record.codex_tool_catalog_key.is_none());
    }

    #[test]
    fn migrated_codex_catalog_key_follows_the_selected_native_id() {
        let db = init_test_database();
        let old_key = "a".repeat(64);
        let new_key = "b".repeat(64);
        db.upsert_agent_chat_session("old", "ws-1", Some("/repo"), "codex")
            .unwrap();
        db.set_agent_chat_native_cursor("old", "old-native", Some(&old_key))
            .unwrap();
        db.upsert_agent_chat_session("new", "ws-1", Some("/repo"), "codex")
            .unwrap();
        db.set_agent_chat_native_cursor("new", "new-native", Some(&new_key))
            .unwrap();

        db.migrate_agent_chat_session("old", "new").unwrap();
        let record = db.get_agent_chat_session("new").unwrap();
        assert_eq!(record.sdk_session_id.as_deref(), Some("old-native"));
        assert_eq!(record.codex_tool_catalog_key.as_deref(), Some(old_key.as_str()));
    }

    #[test]
    fn agent_chat_sessions_clear_sdk_session_id() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws-1", None, "claude")
            .unwrap();
        db.set_agent_chat_sdk_session_id("t", "sdk-uuid-abc")
            .unwrap();
        assert_eq!(
            db.get_agent_chat_session("t")
                .unwrap()
                .sdk_session_id
                .as_deref(),
            Some("sdk-uuid-abc")
        );

        // Stale-session recovery drops the dead id; the row survives.
        db.clear_agent_chat_sdk_session_id("t").unwrap();
        let rec = db.get_agent_chat_session("t").unwrap();
        assert_eq!(rec.sdk_session_id, None);

        // Idempotent — clearing an already-null / unknown row is a no-op.
        db.clear_agent_chat_sdk_session_id("t").unwrap();
        db.clear_agent_chat_sdk_session_id("no-such-thread")
            .unwrap();
    }

    #[test]
    fn agent_chat_sessions_title_roundtrip() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws-1", None, "claude")
            .unwrap();
        assert_eq!(db.get_agent_chat_title("t"), None);
        db.set_agent_chat_title("t", "Refactor the auth layer")
            .unwrap();
        assert_eq!(
            db.get_agent_chat_title("t").as_deref(),
            Some("Refactor the auth layer")
        );
        // Updating overwrites.
        db.set_agent_chat_title("t", "Rename").unwrap();
        assert_eq!(db.get_agent_chat_title("t").as_deref(), Some("Rename"));
    }

    #[test]
    fn agent_chat_sessions_list_filters_by_workspace_and_cwd() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t1", "ws-a", Some("/p1"), "claude")
            .unwrap();
        db.set_agent_chat_sdk_session_id("t1", "sdk-t1").unwrap();
        db.upsert_agent_chat_session("t2", "ws-a", Some("/p2"), "claude")
            .unwrap();
        db.set_agent_chat_sdk_session_id("t2", "sdk-t2").unwrap();
        db.upsert_agent_chat_session("t3", "ws-b", Some("/p1"), "claude")
            .unwrap();
        db.set_agent_chat_sdk_session_id("t3", "sdk-t3").unwrap();

        // Workspace-only scope returns every row in that workspace.
        let all_in_a = db.list_agent_chat_sessions("ws-a", None, 100);
        assert_eq!(all_in_a.len(), 2);

        // Workspace + cwd scope narrows further.
        let p1_in_a = db.list_agent_chat_sessions("ws-a", Some("/p1"), 100);
        assert_eq!(p1_in_a.len(), 1);
        assert_eq!(p1_in_a[0].thread_id, "t1");

        // Different workspace returns no crossover.
        let p1_in_b = db.list_agent_chat_sessions("ws-b", Some("/p1"), 100);
        assert_eq!(p1_in_b.len(), 1);
        assert_eq!(p1_in_b[0].thread_id, "t3");
    }

    #[test]
    fn agent_chat_sessions_list_hides_rows_without_sdk_session_id() {
        // Rows created by every start_session() but never graduated
        // to "have an SDK session id" are useless for resume — they
        // shouldn't appear in the dropdown. This is the main
        // practical cause of dropdown clutter: every silent restart
        // creates a fresh row and most never receive a
        // ResumeCursorUpdated event.
        let db = init_test_database();
        db.upsert_agent_chat_session("with-id", "ws", Some("/p"), "claude")
            .unwrap();
        db.set_agent_chat_sdk_session_id("with-id", "sdk-uuid")
            .unwrap();
        db.upsert_agent_chat_session("no-id", "ws", Some("/p"), "claude")
            .unwrap();

        let listed = db.list_agent_chat_sessions("ws", None, 100);
        assert_eq!(listed.len(), 1);
        assert_eq!(listed[0].thread_id, "with-id");

        let scoped = db.list_agent_chat_sessions("ws", Some("/p"), 100);
        assert_eq!(scoped.len(), 1);
        assert_eq!(scoped[0].thread_id, "with-id");
    }

    #[test]
    fn collapse_duplicate_agent_chat_sessions_keeps_survivor() {
        // Simulate the resume flow creating multiple rows for the
        // same logical chat: each row shares an sdk_session_id but
        // has a fresh thread_id.
        let db = init_test_database();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, title, created_at, last_active_at)
                 VALUES ('oldest', 'sdk-xyz', 'ws', 'claude', 'Original', '2025-01-01', '2025-01-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('middle', 'sdk-xyz', 'ws', 'claude', '2025-02-01', '2025-02-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('newest', 'sdk-xyz', 'ws', 'claude', '2025-03-01', '2025-03-01')",
                [],
            )
            .unwrap();
        }

        db.collapse_duplicate_agent_chat_sessions("sdk-xyz")
            .unwrap();

        // Only the newest row survives.
        assert!(db.get_agent_chat_session("oldest").is_none());
        assert!(db.get_agent_chat_session("middle").is_none());
        let survivor = db.get_agent_chat_session("newest").unwrap();
        // Title carried forward from the original row.
        assert_eq!(survivor.title.as_deref(), Some("Original"));
        // created_at carried forward to the earliest value.
        assert_eq!(survivor.created_at, "2025-01-01");
    }

    #[test]
    fn collapse_duplicate_agent_chat_sessions_carries_forward_config() {
        // Regression: reopening a session from the history dropdown
        // starts a fresh (most-recently-active) resume row with NULL
        // config, which becomes the survivor. The merge must carry the
        // original row's per-thread model / effort / context /
        // permission-mode onto the survivor before the original is
        // DELETEd, or the user's saved selection is silently lost.
        let db = init_test_database();
        {
            let conn = db.conn.lock().unwrap();
            // Original row (older) carries the user's real config.
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at,
                      model, effort, context_window, permission_mode, fast_mode)
                 VALUES ('original', 'sdk-xyz', 'ws', 'claude', '2025-01-01', '2025-01-01',
                         'claude-opus-4-8', 'high', '1m', 'acceptEdits', 1)",
                [],
            )
            .unwrap();
            // Freshly-minted resume row (more recent) with NULL config.
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('resume', 'sdk-xyz', 'ws', 'claude', '2025-02-01', '2025-02-01')",
                [],
            )
            .unwrap();
        }

        db.collapse_duplicate_agent_chat_sessions("sdk-xyz")
            .unwrap();

        // The resume row survives, but the original's config is
        // backfilled onto it.
        assert!(db.get_agent_chat_session("original").is_none());
        let survivor = db.get_agent_chat_session("resume").unwrap();
        assert_eq!(survivor.model.as_deref(), Some("claude-opus-4-8"));
        assert_eq!(survivor.effort.as_deref(), Some("high"));
        assert_eq!(survivor.context_window.as_deref(), Some("1m"));
        assert_eq!(survivor.permission_mode.as_deref(), Some("acceptEdits"));
        assert!(survivor.fast_mode);
    }

    #[test]
    fn a_reopened_chat_is_merged_even_when_its_session_id_changed() {
        // Codex resumes a chat that never finished a turn under a new native
        // id, and a reopened Claude row has no id until its first turn. The
        // reopen still names the chat it continues.
        let db = init_test_database();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute_batch(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, title, model, created_at, last_active_at)
                 VALUES ('codex-old', 'native-old', 'ws', 'codex', 'Original', 'gpt', '2025-01-01', '2025-01-01'),
                        ('codex-new', 'native-new', 'ws', 'codex', NULL, NULL, '2025-03-01', '2025-03-01'),
                        ('claude-old', 'sdk-1', 'ws', 'claude', 'Claude chat', NULL, '2025-01-01', '2025-01-01'),
                        ('claude-new', NULL, 'ws', 'claude', NULL, NULL, '2025-03-01', '2025-03-01'),
                        ('other', 'sdk-2', 'ws', 'claude', 'Other', NULL, '2025-01-01', '2025-01-01')",
            )
            .unwrap();
        }
        db.append_agent_chat_message("codex-old", r#"{"type":"user_message","text":"hi"}"#)
            .unwrap();

        let cleanup = db.merge_reopened_agent_chat_session("codex-old", "codex-new").unwrap();
        assert_eq!((cleanup.survivor.as_str(), cleanup.thread_ids.clone()), ("codex-new", vec!["codex-old".to_string()]));
        assert!(db.get_agent_chat_session("codex-old").is_none());
        let codex = db.get_agent_chat_session("codex-new").unwrap();
        assert_eq!(codex.sdk_session_id.as_deref(), Some("native-new"), "the session that runs now");
        assert_eq!((codex.title.as_deref(), codex.model.as_deref()), (Some("Original"), Some("gpt")));
        assert_eq!(codex.created_at, "2025-01-01");
        assert_eq!(db.list_agent_chat_messages("codex-new").len(), 1);

        db.merge_reopened_agent_chat_session("claude-old", "claude-new").unwrap();
        let claude = db.get_agent_chat_session("claude-new").unwrap();
        assert_eq!(claude.sdk_session_id.as_deref(), Some("sdk-1"), "still listed in history");

        // Another provider's chat, or one that is gone, is never merged.
        assert!(db.merge_reopened_agent_chat_session("codex-new", "claude-new").unwrap().thread_ids.is_empty());
        assert!(db.merge_reopened_agent_chat_session("missing", "other").unwrap().thread_ids.is_empty());
        assert!(db.get_agent_chat_session("codex-new").is_some());
    }

    #[test]
    fn a_collapse_merges_away_only_rows_cleared_by_the_caller() {
        let db = init_test_database();
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('old', 'sdk-1', 'ws', 'claude', '2025-01-01', '2025-01-01'),
                        ('new', 'sdk-1', 'ws', 'claude', '2025-03-01', '2025-03-01')",
            )
            .unwrap();
        let cleared = |ids: &[&str]| ids.iter().map(|id| id.to_string()).collect::<HashSet<_>>();
        // The survivor needn't be cleared (it isn't deleted); "old" must be.
        let skipped = db.collapse_duplicate_agent_chat_sessions_if_cleared("sdk-1", &cleared(&["new"])).unwrap();
        assert!(skipped.thread_ids.is_empty());
        assert!(db.get_agent_chat_session("old").is_some());
        // A row that joined the group after the caller looked wasn't cleared.
        db.conn
            .lock()
            .unwrap()
            .execute_batch(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('late', 'sdk-1', 'ws', 'claude', '2025-02-01', '2025-02-01')",
            )
            .unwrap();
        let skipped = db.collapse_duplicate_agent_chat_sessions_if_cleared("sdk-1", &cleared(&["old"])).unwrap();
        assert!(skipped.thread_ids.is_empty());
        assert!(db.get_agent_chat_session("late").is_some());
        let merged = db.collapse_duplicate_agent_chat_sessions_if_cleared("sdk-1", &cleared(&["old", "late"])).unwrap();
        assert_eq!(merged.thread_ids, vec!["late".to_string(), "old".to_string()]);
    }

    #[test]
    fn collapse_duplicate_agent_chat_sessions_is_noop_when_no_match() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws", None, "claude")
            .unwrap();
        // No sdk_session_id set — collapse must not touch the row.
        db.collapse_duplicate_agent_chat_sessions("sdk-missing")
            .unwrap();
        assert!(db.get_agent_chat_session("t").is_some());
    }

    #[test]
    fn collapse_duplicate_agent_chat_sessions_returns_external_cleanup() {
        let db = init_test_database();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, cwd, provider, created_at, last_active_at)
                 VALUES ('old', 'sdk-cleanup', 'ws', '/repo/cwd', 'codex', '2025-01-01', '2025-01-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, cwd, provider, created_at, last_active_at)
                 VALUES ('new', 'sdk-cleanup', 'ws', '/repo/new', 'codex', '2025-02-01', '2025-02-01')",
                [],
            )
            .unwrap();
        }
        db.upsert_agent_chat_turn_checkpoint(&sample_turn_checkpoint("old", 1, "nonce", 0))
            .unwrap();
        db.upsert_agent_chat_checkpoint(&AgentChatCheckpointRecord {
            thread_id: "old".to_string(),
            workspace_id: "ws".to_string(),
            repo_path: "/repo/legacy".to_string(),
            ref_name: "refs/codemux/checkpoints/old".to_string(),
            snapshot_commit: "legacy-snapshot".to_string(),
            head_commit: "head".to_string(),
            branch: Some("main".to_string()),
            created_at: String::new(),
        })
        .unwrap();

        let cleanup = db
            .collapse_duplicate_agent_chat_sessions("sdk-cleanup")
            .unwrap();

        assert_eq!(cleanup.thread_ids, vec!["old"]);
        assert_eq!(
            cleanup.repo_paths,
            vec![
                ("old".to_string(), "/repo/cwd".to_string()),
                ("old".to_string(), "/repo/legacy".to_string()),
                ("old".to_string(), "/tmp/checkpoint-repo".to_string()),
            ]
        );
        assert_eq!(
            cleanup.checkpoint_refs,
            vec![
                (
                    "/repo/legacy".to_string(),
                    "refs/codemux/checkpoints/old".to_string(),
                ),
                (
                    "/tmp/checkpoint-repo".to_string(),
                    "refs/codemux/turn-checkpoints/old/1".to_string(),
                ),
            ]
        );
        assert!(db.get_agent_chat_session("old").is_none());
        assert!(db.list_agent_chat_turn_checkpoints("old").is_empty());
        assert!(db.get_agent_chat_checkpoint("old").is_none());
        assert!(db.get_agent_chat_session("new").is_some());
    }

    #[test]
    fn agent_chat_sessions_list_orders_by_last_active_desc() {
        let db = init_test_database();
        // Seed with explicit timestamps so ordering is deterministic.
        // Each row needs a non-null sdk_session_id or list() filters
        // it out.
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('old', 'sdk-old', 'ws', 'claude', '2025-01-01', '2025-01-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('newest', 'sdk-newest', 'ws', 'claude', '2025-01-01', '2025-06-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('mid', 'sdk-mid', 'ws', 'claude', '2025-01-01', '2025-03-01')",
                [],
            )
            .unwrap();
        }
        let rows = db.list_agent_chat_sessions("ws", None, 10);
        assert_eq!(rows.len(), 3);
        assert_eq!(rows[0].thread_id, "newest");
        assert_eq!(rows[1].thread_id, "mid");
        assert_eq!(rows[2].thread_id, "old");
    }

    #[test]
    fn agent_chat_sessions_touch_floats_to_top() {
        let db = init_test_database();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('a', 'sdk-a', 'ws', 'claude', '2025-01-01', '2025-01-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('b', 'sdk-b', 'ws', 'claude', '2025-01-01', '2025-06-01')",
                [],
            )
            .unwrap();
        }
        // Before touch, 'b' is on top.
        let before = db.list_agent_chat_sessions("ws", None, 10);
        assert_eq!(before[0].thread_id, "b");

        // After touch on 'a', 'a' has today's timestamp → top.
        db.touch_agent_chat_session("a").unwrap();
        let after = db.list_agent_chat_sessions("ws", None, 10);
        assert_eq!(after[0].thread_id, "a");
    }

    #[test]
    fn agent_chat_sessions_delete_is_idempotent() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws", None, "claude")
            .unwrap();
        assert!(db.get_agent_chat_session("t").is_some());
        db.delete_agent_chat_session("t").unwrap();
        assert!(db.get_agent_chat_session("t").is_none());
        // Second call is a no-op.
        db.delete_agent_chat_session("t").unwrap();
    }

    #[test]
    fn agent_chat_sessions_migrate_carries_forward_identity() {
        let db = init_test_database();
        db.upsert_agent_chat_session("old", "ws", Some("/p"), "claude")
            .unwrap();
        db.set_agent_chat_title("old", "My chat").unwrap();
        db.set_agent_chat_sdk_session_id("old", "sdk-uuid").unwrap();

        // Simulate migrateThreadId: caller upserts the new row first,
        // then asks us to carry forward the identity fields.
        db.upsert_agent_chat_session("new", "ws", Some("/p"), "claude")
            .unwrap();
        db.migrate_agent_chat_session("old", "new").unwrap();

        assert!(db.get_agent_chat_session("old").is_none());
        let rec = db.get_agent_chat_session("new").unwrap();
        assert_eq!(rec.title.as_deref(), Some("My chat"));
        assert_eq!(rec.sdk_session_id.as_deref(), Some("sdk-uuid"));
    }

    // ── Per-thread chat config (restart-resume follow-up) ──

    #[test]
    fn agent_chat_session_config_defaults_null_on_fresh_row() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws", Some("/p"), "claude")
            .unwrap();
        let rec = db.get_agent_chat_session("t").expect("row exists");
        // A brand-new row has no nullable config yet and uses Standard speed.
        assert_eq!(rec.model, None);
        assert_eq!(rec.effort, None);
        assert_eq!(rec.context_window, None);
        assert_eq!(rec.permission_mode, None);
        assert!(!rec.fast_mode);
    }

    #[test]
    fn agent_chat_session_config_roundtrip_and_get_null_sdk_row() {
        let db = init_test_database();
        // No sdk_session_id set — this is exactly the post-restart state
        // `agent_chat_get_session` must still return (unlike the history
        // list, which filters NULL-sdk rows out).
        db.upsert_agent_chat_session("t", "ws", Some("/p"), "claude")
            .unwrap();
        db.update_agent_chat_session_config(
            "t",
            &AgentChatSessionConfig {
                model: AgentChatSessionConfig::set("claude-opus-4-8"),
                effort: AgentChatSessionConfig::set("high"),
                context_window: AgentChatSessionConfig::set("1m"),
                permission_mode: AgentChatSessionConfig::set("acceptEdits"),
                fast_mode: Some(true),
                service_tier: None,
            },
        )
        .unwrap();

        let rec = db
            .get_agent_chat_session("t")
            .expect("get returns the row even with a NULL sdk_session_id");
        assert_eq!(rec.sdk_session_id, None);
        assert_eq!(rec.model.as_deref(), Some("claude-opus-4-8"));
        assert_eq!(rec.effort.as_deref(), Some("high"));
        assert_eq!(rec.context_window.as_deref(), Some("1m"));
        assert_eq!(rec.permission_mode.as_deref(), Some("acceptEdits"));
        assert!(rec.fast_mode);
    }

    #[test]
    fn agent_chat_update_session_config_only_overwrites_provided_fields() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws", Some("/p"), "claude")
            .unwrap();
        db.update_agent_chat_session_config(
            "t",
            &AgentChatSessionConfig {
                model: AgentChatSessionConfig::set("claude-opus-4-8"),
                effort: AgentChatSessionConfig::set("high"),
                context_window: AgentChatSessionConfig::set("1m"),
                permission_mode: AgentChatSessionConfig::set("default"),
                fast_mode: Some(true),
                service_tier: None,
            },
        )
        .unwrap();

        // A partial update (only model) must leave the other columns
        // untouched — an absent (`None`) field is omitted from the UPDATE.
        db.update_agent_chat_session_config(
            "t",
            &AgentChatSessionConfig {
                model: AgentChatSessionConfig::set("claude-sonnet-4-5"),
                ..AgentChatSessionConfig::default()
            },
        )
        .unwrap();

        let rec = db.get_agent_chat_session("t").unwrap();
        assert_eq!(rec.model.as_deref(), Some("claude-sonnet-4-5"));
        assert_eq!(rec.effort.as_deref(), Some("high"), "effort preserved");
        assert_eq!(
            rec.context_window.as_deref(),
            Some("1m"),
            "context_window preserved"
        );
        assert_eq!(
            rec.permission_mode.as_deref(),
            Some("default"),
            "permission_mode preserved"
        );
        assert!(rec.fast_mode, "fast_mode preserved");
    }

    #[test]
    fn agent_chat_update_session_config_explicit_null_clears_column() {
        // Regression: the model-change compat reset sends an explicit
        // `null` for effort / context_window when the new model no longer
        // supports them. That must CLEAR the column (`Some(None)`), not be
        // dropped as "leave untouched" — otherwise a model-incompatible
        // effort/context survives a restart and gets re-applied.
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws", Some("/p"), "claude")
            .unwrap();
        db.update_agent_chat_session_config(
            "t",
            &AgentChatSessionConfig {
                model: AgentChatSessionConfig::set("claude-opus-4-8"),
                effort: AgentChatSessionConfig::set("high"),
                context_window: AgentChatSessionConfig::set("1m"),
                ..AgentChatSessionConfig::default()
            },
        )
        .unwrap();

        // Switch to a model with no effort levels / no 1m context: the
        // patch keeps `model`, but clears effort + context to NULL while
        // leaving permission_mode (absent) untouched.
        db.update_agent_chat_session_config(
            "t",
            &AgentChatSessionConfig {
                model: AgentChatSessionConfig::set("claude-haiku-4-5"),
                effort: Some(None),
                context_window: Some(None),
                permission_mode: None,
                fast_mode: None,
                service_tier: None,
            },
        )
        .unwrap();

        let rec = db.get_agent_chat_session("t").unwrap();
        assert_eq!(rec.model.as_deref(), Some("claude-haiku-4-5"));
        assert_eq!(rec.effort, None, "explicit null cleared effort");
        assert_eq!(
            rec.context_window, None,
            "explicit null cleared context_window"
        );
    }

    #[test]
    fn agent_chat_update_session_config_null_deserializes_to_clear() {
        // The tri-state must survive the JSON wire: an explicit `null`
        // from the frontend patch deserializes to `Some(None)` (clear),
        // while an absent field stays `None` (leave untouched).
        let cfg: AgentChatSessionConfig = serde_json::from_str(
            r#"{ "model": "claude-haiku-4-5", "effort": null, "context_window": null }"#,
        )
        .unwrap();
        assert_eq!(cfg.model, Some(Some("claude-haiku-4-5".to_string())));
        assert_eq!(cfg.effort, Some(None), "explicit null → clear");
        assert_eq!(cfg.context_window, Some(None), "explicit null → clear");
        assert_eq!(cfg.permission_mode, None, "absent field → untouched");
    }

    #[test]
    fn upsert_preserves_config_on_conflict() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws", Some("/p"), "claude")
            .unwrap();
        db.update_agent_chat_session_config(
            "t",
            &AgentChatSessionConfig {
                model: AgentChatSessionConfig::set("claude-opus-4-8"),
                ..AgentChatSessionConfig::default()
            },
        )
        .unwrap();
        // A later upsert (e.g. a silent restart bumping last_active_at)
        // must not clobber the persisted config.
        db.upsert_agent_chat_session("t", "ws", Some("/p2"), "claude")
            .unwrap();
        let rec = db.get_agent_chat_session("t").unwrap();
        assert_eq!(rec.cwd.as_deref(), Some("/p2"), "cwd refreshed by upsert");
        assert_eq!(
            rec.model.as_deref(),
            Some("claude-opus-4-8"),
            "config survives the upsert"
        );
    }

    #[test]
    fn agent_chat_sessions_migrate_carries_forward_config() {
        let db = init_test_database();
        db.upsert_agent_chat_session("old", "ws", Some("/p"), "claude")
            .unwrap();
        db.update_agent_chat_session_config(
            "old",
            &AgentChatSessionConfig {
                model: AgentChatSessionConfig::set("claude-opus-4-8"),
                effort: AgentChatSessionConfig::set("xhigh"),
                context_window: AgentChatSessionConfig::set("1m"),
                permission_mode: AgentChatSessionConfig::set("bypassPermissions"),
                fast_mode: Some(true),
                service_tier: None,
            },
        )
        .unwrap();

        db.upsert_agent_chat_session("new", "ws", Some("/p"), "claude")
            .unwrap();
        db.migrate_agent_chat_session("old", "new").unwrap();

        let rec = db.get_agent_chat_session("new").expect("migrated row");
        assert_eq!(rec.model.as_deref(), Some("claude-opus-4-8"));
        assert_eq!(rec.effort.as_deref(), Some("xhigh"));
        assert_eq!(rec.context_window.as_deref(), Some("1m"));
        assert_eq!(rec.permission_mode.as_deref(), Some("bypassPermissions"));
        assert!(rec.fast_mode);
    }

    #[test]
    fn list_agent_chat_sessions_returns_config_columns() {
        let db = init_test_database();
        db.upsert_agent_chat_session("t", "ws", Some("/p"), "claude")
            .unwrap();
        db.set_agent_chat_sdk_session_id("t", "sdk-1").unwrap();
        db.update_agent_chat_session_config(
            "t",
            &AgentChatSessionConfig {
                model: AgentChatSessionConfig::set("claude-opus-4-8"),
                effort: AgentChatSessionConfig::set("high"),
                fast_mode: Some(true),
                ..AgentChatSessionConfig::default()
            },
        )
        .unwrap();
        let rows = db.list_agent_chat_sessions("ws", None, 10);
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0].model.as_deref(), Some("claude-opus-4-8"));
        assert_eq!(rows[0].effort.as_deref(), Some("high"));
        assert!(rows[0].fast_mode);
    }

    #[test]
    fn update_config_on_missing_row_is_noop() {
        let db = init_test_database();
        // No row for "ghost" — the UPDATE matches zero rows and returns Ok.
        db.update_agent_chat_session_config(
            "ghost",
            &AgentChatSessionConfig {
                model: AgentChatSessionConfig::set("claude-opus-4-8"),
                ..AgentChatSessionConfig::default()
            },
        )
        .expect("update on missing row is a no-op, not an error");
        assert!(db.get_agent_chat_session("ghost").is_none());
    }

    #[test]
    fn agent_chat_sessions_limit_caps_rows() {
        let db = init_test_database();
        for i in 0..10 {
            db.upsert_agent_chat_session(&format!("t{i}"), "ws", None, "claude")
            .unwrap();
            db.set_agent_chat_sdk_session_id(&format!("t{i}"), &format!("sdk-{i}"))
                .unwrap();
        }
        let capped = db.list_agent_chat_sessions("ws", None, 3);
        assert_eq!(capped.len(), 3);
    }

    // ── Agent Chat Messages ──

    fn seed_session(db: &DatabaseStore, thread_id: &str) {
        db.upsert_agent_chat_session(thread_id, "ws", Some("/p"), "claude")
            .unwrap();
    }

    #[test]
    fn session_mentions_are_workspace_scoped_safe_and_checkout_first() {
        let db = init_test_database();
        seed_session(&db, "current");
        db.set_agent_chat_title("current", "Current checkout work")
            .unwrap();
        db.append_agent_chat_message(
            "current",
            r#"{"type":"user_message","text":"opening task"}"#,
        )
        .unwrap();
        db.append_agent_chat_message(
            "current",
            r#"{"type":"item_completed","item":{"kind":"tool_result","content":"private tool bytes"}}"#,
        )
        .unwrap();
        db.append_agent_chat_message(
            "current",
            r#"{"type":"item_completed","item":{"kind":"assistant_text","text":"latest safe progress"}}"#,
        )
        .unwrap();

        db.upsert_agent_chat_session("other-cwd", "ws", Some("/worktree"), "codex")
            .unwrap();
        db.append_agent_chat_message(
            "other-cwd",
            r#"{"type":"user_message","text":"worktree task"}"#,
        )
        .unwrap();
        db.upsert_agent_chat_session("outside", "other", Some("/p"), "claude")
            .unwrap();
        db.append_agent_chat_message(
            "outside",
            r#"{"type":"user_message","text":"must stay outside"}"#,
        )
        .unwrap();

        let rows = db
            .list_agent_chat_session_mentions("ws", Some("/p"), None, 20)
            .unwrap();
        assert_eq!(rows.len(), 2);
        assert_eq!(rows[0].thread_id, "current");
        assert_eq!(rows[0].preview, "latest safe progress");
        assert_eq!(rows[0].message_count, 2, "tool output is not indexed");
        assert_eq!(rows[1].thread_id, "other-cwd");

        let excluded = db
            .list_agent_chat_session_mentions("ws", Some("/p"), Some("current"), 20)
            .unwrap();
        assert_eq!(excluded.len(), 1);
        assert_eq!(excluded[0].thread_id, "other-cwd");

        let visible = db.list_agent_chat_visible_messages("current").unwrap();
        assert_eq!(
            visible,
            vec![
                AgentChatVisibleMessage {
                    role: "user".into(),
                    content: "opening task".into(),
                },
                AgentChatVisibleMessage {
                    role: "assistant".into(),
                    content: "latest safe progress".into(),
                },
            ],
        );
    }

    #[test]
    fn agent_chat_search_indexes_only_visible_conversation_prose() {
        let db = init_test_database();
        seed_session(&db, "t");
        db.set_agent_chat_title("t", "Release investigation")
            .unwrap();

        let user_id = db
            .append_agent_chat_message(
                "t",
                r#"{"type":"user_message","text":"Investigate deployment latency"}"#,
            )
            .unwrap()
            .unwrap();
        let assistant_id = db
            .append_agent_chat_message(
                "t",
                r#"{"type":"item_completed","thread_id":"t","turn_id":"turn-7","item":{"kind":"assistant_text","text":"The deployment bottleneck is the cache warmup."}}"#,
            )
            .unwrap()
            .unwrap();
        db.append_agent_chat_message(
            "t",
            r#"{"type":"item_completed","thread_id":"t","turn_id":"turn-7","item":{"kind":"tool_result","content":"toolbodysecret deployment"}}"#,
        )
        .unwrap();
        db.append_agent_chat_message(
            "t",
            r#"{"type":"item_completed","thread_id":"t","turn_id":"turn-7","subagent_id":"sub-1","item":{"kind":"assistant_text","text":"subagentsecret deployment"}}"#,
        )
        .unwrap();
        db.append_agent_chat_message(
            "t",
            r#"{"type":"item_completed","thread_id":"t","turn_id":"turn-7","item":{"kind":"assistant_thinking","text":"thinkingsecret deployment"}}"#,
        )
        .unwrap();

        let hits = db
            .search_agent_chat("deploy", &["ws".to_string()], 20)
            .unwrap();
        assert_eq!(hits.len(), 2, "user and top-level assistant text only");
        assert!(hits.iter().any(|hit| {
            hit.role == "user" && hit.message_id == Some(user_id) && hit.turn_id.is_none()
        }));
        assert!(hits.iter().any(|hit| {
            hit.role == "assistant"
                && hit.message_id == Some(assistant_id)
                && hit.turn_id.as_deref() == Some("turn-7")
        }));
        for excluded in ["toolbodysecret", "subagentsecret", "thinkingsecret"] {
            assert!(db
                .search_agent_chat(excluded, &["ws".to_string()], 20)
                .unwrap()
                .is_empty());
        }
    }

    #[test]
    fn conversation_history_tools_page_search_and_enforce_workspace_scope() {
        let db = init_test_database();
        seed_session(&db, "source");
        let first = db
            .append_agent_chat_message(
                "source",
                r#"{"type":"user_message","text":"Investigate the azure timeout"}"#,
            )
            .unwrap()
            .unwrap();
        db.append_agent_chat_message(
            "source",
            r#"{"type":"item_completed","turn_id":"turn-1","item":{"kind":"tool_result","content":"azure-tool-secret"}}"#,
        )
        .unwrap();
        let second = db
            .append_agent_chat_message(
                "source",
                r#"{"type":"item_completed","turn_id":"turn-1","item":{"kind":"assistant_text","text":"The retry now uses bounded backoff."}}"#,
            )
            .unwrap()
            .unwrap();
        let third = db
            .append_agent_chat_message(
                "source",
                r#"{"type":"user_message","text":"Verify the timeout test"}"#,
            )
            .unwrap()
            .unwrap();

        let first_page = db
            .read_agent_chat_history_page("ws", "source", None, 2)
            .unwrap();
        assert_eq!(first_page.total_visible_messages, 3);
        assert_eq!(
            first_page
                .messages
                .iter()
                .map(|message| message.message_id)
                .collect::<Vec<_>>(),
            vec![first, second]
        );
        assert_eq!(first_page.next_cursor, Some(second));

        let second_page = db
            .read_agent_chat_history_page("ws", "source", first_page.next_cursor, 2)
            .unwrap();
        assert_eq!(second_page.messages.len(), 1);
        assert_eq!(second_page.messages[0].message_id, third);
        assert_eq!(second_page.next_cursor, None);

        let hits = db
            .search_agent_chat_history("ws", "source", "timeout", 10)
            .unwrap();
        assert_eq!(hits.len(), 2);
        assert!(hits.iter().all(|hit| hit.snippet.contains("timeout")));
        assert!(db
            .search_agent_chat_history("ws", "source", "azure-tool-secret", 10)
            .unwrap()
            .is_empty());

        assert_eq!(
            db.read_agent_chat_history_page("other", "source", None, 10)
                .unwrap_err(),
            "conversation_outside_workspace"
        );
        assert_eq!(
            db.search_agent_chat_history("other", "source", "timeout", 10)
                .unwrap_err(),
            "conversation_outside_workspace"
        );
    }

    #[test]
    fn handoff_summary_cache_is_revisioned_replaceable_and_cascades() {
        let db = init_test_database();
        seed_session(&db, "source");
        let revision = db
            .append_agent_chat_message(
                "source",
                r#"{"type":"user_message","text":"Build a handoff"}"#,
            )
            .unwrap()
            .unwrap();
        assert_eq!(db.agent_chat_visible_revision("source").unwrap(), revision);

        db.put_agent_chat_handoff_summary(
            "source",
            revision,
            "codex",
            "gpt-5.6-luna",
            Some("low"),
            1,
            "## Goal\nBuild a handoff",
        )
        .unwrap();
        let cached = db
            .get_agent_chat_handoff_summary("source")
            .unwrap()
            .unwrap();
        assert_eq!(cached.revision_message_id, revision);
        assert_eq!(cached.summarizer_model, "gpt-5.6-luna");

        db.put_agent_chat_handoff_summary(
            "source",
            revision,
            "claude",
            "claude-haiku-4-5",
            None,
            2,
            "## Goal\nUpdated",
        )
        .unwrap();
        let replaced = db
            .get_agent_chat_handoff_summary("source")
            .unwrap()
            .unwrap();
        assert_eq!(replaced.summarizer_provider, "claude");
        assert_eq!(replaced.prompt_version, 2);
        assert_eq!(replaced.summary, "## Goal\nUpdated");

        db.delete_agent_chat_session("source").unwrap();
        assert!(db
            .get_agent_chat_handoff_summary("source")
            .unwrap()
            .is_none());
    }

    #[test]
    fn agent_chat_search_includes_titles_and_respects_workspace_scope() {
        let db = init_test_database();
        seed_session(&db, "inside");
        db.set_agent_chat_title("inside", "Virtualized transcript fix")
            .unwrap();
        db.upsert_agent_chat_session("outside", "other-ws", None, "codex")
            .unwrap();
        db.set_agent_chat_title("outside", "Virtualized transcript elsewhere")
            .unwrap();

        let hits = db
            .search_agent_chat("transcript", &["ws".to_string()], 10)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].thread_id, "inside");
        assert_eq!(hits[0].role, "title");
        assert_eq!(hits[0].message_id, None);
        assert_eq!(hits[0].workspace_id, "ws");
        assert!(db
            .search_agent_chat("transcript", &[], 10)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn agent_chat_search_index_tracks_migration_deletion_and_backfill() {
        let db = init_test_database();
        seed_session(&db, "old");
        let message_id = db
            .append_agent_chat_message(
                "old",
                r#"{"type":"user_message","text":"durable migration marker"}"#,
            )
            .unwrap()
            .unwrap();
        db.upsert_agent_chat_session("new", "ws", Some("/p"), "claude")
            .unwrap();
        db.migrate_agent_chat_session("old", "new").unwrap();

        let migrated = db
            .search_agent_chat("migration", &["ws".to_string()], 10)
            .unwrap();
        assert_eq!(migrated.len(), 1);
        assert_eq!(migrated[0].thread_id, "new");
        assert_eq!(migrated[0].message_id, Some(message_id));

        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "DELETE FROM agent_chat_search WHERE rowid = ?1",
                params![message_id],
            )
            .unwrap();
            conn.execute("UPDATE schema_version SET version = 13", [])
                .unwrap();
            create_schema(&conn).unwrap();
        }
        assert_eq!(
            db.search_agent_chat("migration", &["ws".to_string()], 10)
                .unwrap()
                .len(),
            1,
            "schema startup backfills a missing index row"
        );

        db.delete_agent_chat_session("new").unwrap();
        assert!(db
            .search_agent_chat("migration", &["ws".to_string()], 10)
            .unwrap()
            .is_empty());
    }

    #[test]
    fn agent_chat_messages_append_and_list_preserves_insertion_order() {
        let db = init_test_database();
        seed_session(&db, "t");

        for i in 0..5 {
            db.append_agent_chat_message("t", &format!(r#"{{"i":{i}}}"#))
                .unwrap();
        }

        let rows = db.list_agent_chat_messages("t");
        assert_eq!(rows.len(), 5);
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row, &format!(r#"{{"i":{i}}}"#));
        }
    }

    #[test]
    fn agent_chat_messages_append_returns_monotonic_row_ids() {
        let db = init_test_database();
        seed_session(&db, "t");

        let first = db.append_agent_chat_message("t", r#"{"i":0}"#).unwrap();
        let second = db.append_agent_chat_message("t", r#"{"i":1}"#).unwrap();
        assert!(first.is_some() && second.is_some());
        assert!(second.unwrap() > first.unwrap());
        // The swallowed FK case wrote nothing, so it has no position.
        assert_eq!(
            db.append_agent_chat_message("ghost", r#"{}"#).unwrap(),
            None
        );
    }

    #[test]
    fn agent_chat_messages_after_filters_by_cursor_and_keeps_order() {
        let db = init_test_database();
        seed_session(&db, "t");
        let mut ids = Vec::new();
        for i in 0..5 {
            ids.push(
                db.append_agent_chat_message("t", &format!(r#"{{"i":{i}}}"#))
                    .unwrap()
                    .unwrap(),
            );
        }

        // `None` == from the beginning.
        let all = db.list_agent_chat_messages_after("t", None).unwrap();
        assert_eq!(all.len(), 5);
        assert_eq!(all[0].0, ids[0]);
        assert_eq!(all[4].1, r#"{"i":4}"#);
        assert!(all[0].2 > 1_700_000_000_000);
        assert!(all.windows(2).all(|w| w[0].0 < w[1].0));

        // A cursor is exclusive.
        let tail = db.list_agent_chat_messages_after("t", Some(ids[2])).unwrap();
        assert_eq!(tail.len(), 2);
        assert_eq!(tail[0].1, r#"{"i":3}"#);

        // Warm revisit with nothing new.
        assert!(db
            .list_agent_chat_messages_after("t", Some(ids[4]))
            .unwrap()
            .is_empty());
        // A cursor above the head reads as "nothing new" — the frontend
        // catches that case with `max_agent_chat_message_id`.
        assert!(db
            .list_agent_chat_messages_after("t", Some(ids[4] + 1000))
            .unwrap()
            .is_empty());
    }

    #[test]
    fn agent_chat_messages_after_filters_by_thread() {
        let db = init_test_database();
        seed_session(&db, "t1");
        seed_session(&db, "t2");
        db.append_agent_chat_message("t1", r#"{"a":1}"#).unwrap();
        db.append_agent_chat_message("t2", r#"{"b":2}"#).unwrap();
        db.append_agent_chat_message("t1", r#"{"c":3}"#).unwrap();

        let t1 = db.list_agent_chat_messages_after("t1", None).unwrap();
        assert_eq!(t1.len(), 2);
        assert_eq!(t1[1].1, r#"{"c":3}"#);
        assert_eq!(
            db.list_agent_chat_messages_after("unknown", None)
                .unwrap()
                .len(),
            0
        );
    }

    /// A thread of `turns` user turns, each followed by `per_turn` tool
    /// rows. Returns the ids of the user rows in order.
    fn seed_turns(db: &DatabaseStore, thread_id: &str, turns: usize, per_turn: usize) -> Vec<i64> {
        let mut user_ids = Vec::new();
        for t in 0..turns {
            user_ids.push(
                db.append_agent_chat_message(
                    thread_id,
                    &format!(r#"{{"type":"user_message","text":"turn {t}"}}"#),
                )
                .unwrap()
                .unwrap(),
            );
            for i in 0..per_turn {
                db.append_agent_chat_message(
                    thread_id,
                    &format!(
                        r#"{{"type":"item_completed","item":{{"kind":"tool_use","tool_use_id":"t{t}-{i}"}}}}"#
                    ),
                )
                .unwrap();
            }
        }
        user_ids
    }

    #[test]
    fn subagent_transcript_and_usage_replay_from_parent_history() {
        use crate::agent_provider::{CompletedItem, ProviderRuntimeEvent, SubagentSnapshot, SubagentStatus, ThreadId, TurnId};
        use crate::commands::agent_chat::should_persist_event;

        let directory = tempfile::tempdir().unwrap();
        let path = directory.path().join("chat.sqlite");
        let db = init_test_file_database(&path);
        seed_session(&db, "parent");
        let thread_id = ThreadId("parent".into());
        let events = [
            ProviderRuntimeEvent::SubagentUpdated {
                thread_id: thread_id.clone(),
                subagent: SubagentSnapshot {
                    subagent_id: "grandchild".into(),
                    parent_subagent_id: Some("child".into()),
                    status: SubagentStatus::Running,
                    ..Default::default()
                },
            },
            ProviderRuntimeEvent::ItemCompleted {
                thread_id: thread_id.clone(),
                turn_id: TurnId("turn".into()),
                subagent_id: Some("grandchild".into()),
                item: CompletedItem::AssistantText { text: "The test passed.".into() },
            },
            ProviderRuntimeEvent::SubagentUpdated {
                thread_id: thread_id.clone(),
                subagent: SubagentSnapshot {
                    subagent_id: "grandchild".into(),
                    status: SubagentStatus::Completed,
                    total_tokens: Some(1234),
                    cost_usd: Some(0.01),
                    ..Default::default()
                },
            },
        ];
        for event in &events {
            assert!(should_persist_event(event));
            assert!(db.append_agent_chat_message(&thread_id.0, &serde_json::to_string(event).unwrap())
                .unwrap().is_some());
        }
        drop(db);
        let db = init_test_file_database(&path);
        let rows = db.list_agent_chat_messages_tail(&thread_id.0, 20).unwrap().rows;
        let replayed: Vec<serde_json::Value> = rows.iter()
            .map(|(_, payload, _)| serde_json::from_str(payload).unwrap())
            .collect();
        assert_eq!(replayed, events.iter().map(|event| serde_json::to_value(event).unwrap()).collect::<Vec<_>>());
        assert!(db.list_agent_chat_messages("grandchild").is_empty());
    }

    #[test]
    fn agent_chat_messages_tail_cuts_at_a_user_turn_boundary() {
        let db = init_test_database();
        seed_session(&db, "t");
        // 4 turns × 6 rows = 24 rows; ids are contiguous from the first.
        let users = seed_turns(&db, "t", 4, 5);
        let head = db.max_agent_chat_message_id("t").unwrap();

        // Asking for 8 rows: the newest 8 span the last turn (6 rows) plus
        // two rows of the turn before, so the cut aligns to that turn's
        // `user_message` and the tail holds the last TWO whole turns.
        let tail = db.list_agent_chat_messages_tail("t", 8).unwrap();
        assert_eq!(tail.total_rows, 24);
        assert!(!tail.complete);
        assert_eq!(tail.rows.len(), 12);
        assert_eq!(tail.rows[0].0, users[2]);
        assert_eq!(tail.rows.last().unwrap().0, head);
        assert!(tail.rows.windows(2).all(|w| w[0].0 < w[1].0));
        assert!(tail.rows[0].1.contains(r#""type":"user_message""#));

        // Exactly on a boundary: the newest 6 rows ARE the last turn.
        let exact = db.list_agent_chat_messages_tail("t", 6).unwrap();
        assert_eq!(exact.rows.len(), 6);
        assert_eq!(exact.rows[0].0, users[3]);
        assert!(!exact.complete);

        // A limit that reaches the first turn returns the whole thread.
        let all = db.list_agent_chat_messages_tail("t", 20).unwrap();
        assert_eq!(all.rows.len(), 24);
        assert!(all.complete);
        assert_eq!(all.rows[0].0, users[0]);
    }

    #[test]
    fn agent_chat_messages_tail_short_thread_and_no_boundary_read_everything() {
        let db = init_test_database();
        seed_session(&db, "small");
        seed_turns(&db, "small", 1, 3);
        let small = db.list_agent_chat_messages_tail("small", 400).unwrap();
        assert_eq!(small.rows.len(), 4);
        assert_eq!(small.total_rows, 4);
        assert!(small.complete);

        // No `user_message` at all (a thread of bare tool rows) — nothing
        // to align to, so the tail is the whole thread rather than a
        // fragment the reducer would render as orphans.
        seed_session(&db, "bare");
        for i in 0..10 {
            db.append_agent_chat_message("bare", &format!(r#"{{"i":{i}}}"#))
                .unwrap();
        }
        let bare = db.list_agent_chat_messages_tail("bare", 3).unwrap();
        assert_eq!(bare.rows.len(), 10);
        assert!(bare.complete);

        // A malformed row that merely CONTAINS the marker is skipped by
        // the JSON check, not mistaken for a boundary.
        seed_session(&db, "trap");
        let first = db
            .append_agent_chat_message("trap", r#"{"type":"user_message","text":"real"}"#)
            .unwrap()
            .unwrap();
        for _ in 0..3 {
            db.append_agent_chat_message("trap", r#"{"i":"x"}"#).unwrap();
        }
        db.append_agent_chat_message("trap", r#"garbage "user_message" garbage"#)
            .unwrap();
        db.append_agent_chat_message("trap", r#"{"type":"item_completed","item":{"text":"\"user_message\""}}"#)
            .unwrap();
        let trap = db.list_agent_chat_messages_tail("trap", 2).unwrap();
        assert_eq!(trap.rows[0].0, first);
        assert_eq!(trap.rows.len(), 6);
        assert!(trap.complete);

        let empty = db.list_agent_chat_messages_tail("nope", 5).unwrap();
        assert!(empty.rows.is_empty());
        assert_eq!(empty.total_rows, 0);
        assert!(empty.complete);
    }

    #[test]
    fn agent_chat_messages_before_pages_backwards_in_ascending_order() {
        let db = init_test_database();
        seed_session(&db, "t");
        seed_session(&db, "other");
        let mut ids = Vec::new();
        for i in 0..7 {
            ids.push(
                db.append_agent_chat_message("t", &format!(r#"{{"i":{i}}}"#))
                    .unwrap()
                    .unwrap(),
            );
            db.append_agent_chat_message("other", r#"{"o":1}"#).unwrap();
        }

        let page = db.list_agent_chat_messages_before("t", ids[5], 3).unwrap();
        assert_eq!(
            page.iter().map(|r| r.0).collect::<Vec<_>>(),
            vec![ids[2], ids[3], ids[4]]
        );
        assert_eq!(page[0].1, r#"{"i":2}"#);
        assert!(page[0].2 > 1_700_000_000_000);

        // Walking down: the next page starts strictly below the last one.
        let next = db.list_agent_chat_messages_before("t", page[0].0, 3).unwrap();
        assert_eq!(
            next.iter().map(|r| r.0).collect::<Vec<_>>(),
            vec![ids[0], ids[1]]
        );
        // Short page == the beginning; one more read is empty.
        assert!(db.list_agent_chat_messages_before("t", ids[0], 3).unwrap().is_empty());
        assert!(db.list_agent_chat_messages_before("t", ids[6], 0).unwrap().is_empty());
        // Thread-scoped: `other`'s interleaved rows never leak in.
        let all = db.list_agent_chat_messages_before("t", i64::MAX, 100).unwrap();
        assert_eq!(all.len(), 7);
        assert!(all.iter().all(|r| r.1.starts_with(r#"{"i""#)));
    }

    #[test]
    fn agent_chat_messages_paged_reads_reject_prepare_errors() {
        let db = init_test_database();
        db.conn.lock().unwrap().execute("DROP TABLE agent_chat_messages", []).unwrap();
        let before = format!("{:?}", db.list_agent_chat_messages_before("t", 100, 10));
        assert!(before.starts_with("Err("), "read failure must reject, not EOF: {before}");
        let tail = format!("{:?}", db.list_agent_chat_messages_tail("t", 10));
        assert!(tail.starts_with("Err("), "read failure must reject, not complete: {tail}");
        let after = format!("{:?}", db.list_agent_chat_messages_after("t", None));
        assert!(after.starts_with("Err("), "read failure must reject, not read as empty: {after}");
    }

    #[test]
    fn agent_chat_messages_paged_reads_reject_row_decode_errors() {
        let db = init_test_database();
        seed_session(&db, "t");
        seed_turns(&db, "t", 3, 2);
        // SQLite accepts this TEXT, but julianday returns NULL. Silently
        // filtering the row would turn a corrupt page into a short EOF.
        db.conn.lock().unwrap().execute(
            "UPDATE agent_chat_messages SET created_at = 'invalid' WHERE id =
             (SELECT MIN(id) FROM agent_chat_messages WHERE thread_id = 't')",
            [],
        ).unwrap();
        let before = format!("{:?}", db.list_agent_chat_messages_before("t", i64::MAX, 10));
        assert!(before.starts_with("Err("), "row failure must reject the entire page: {before}");
        let tail = format!("{:?}", db.list_agent_chat_messages_tail("t", 10));
        assert!(tail.starts_with("Err("), "row failure must reject the entire tail: {tail}");
        // The cursor read especially: an empty `Ok` here is exactly what a
        // warm revisit with nothing new looks like, so the pane would stay
        // stale without noticing.
        let after = format!("{:?}", db.list_agent_chat_messages_after("t", None));
        assert!(after.starts_with("Err("), "row failure must reject the cursor read: {after}");
    }

    #[test]
    fn agent_chat_message_head_and_by_id_reads() {
        let db = init_test_database();
        seed_session(&db, "t");
        assert_eq!(db.max_agent_chat_message_id("t"), None);

        let first = db
            .append_agent_chat_message("t", r#"{"i":0}"#)
            .unwrap()
            .unwrap();
        let second = db
            .append_agent_chat_message("t", r#"{"i":1}"#)
            .unwrap()
            .unwrap();
        assert_eq!(db.max_agent_chat_message_id("t"), Some(second));
        assert_eq!(db.max_agent_chat_message_id("nope"), None);

        assert_eq!(
            db.get_agent_chat_message(first).as_deref(),
            Some(r#"{"i":0}"#)
        );
        assert_eq!(db.get_agent_chat_message(second + 999), None);
    }

    #[test]
    fn agent_chat_messages_list_returns_empty_for_unknown_thread() {
        let db = init_test_database();
        assert!(db.list_agent_chat_messages("nope").is_empty());
    }

    #[test]
    fn agent_chat_messages_list_filters_by_thread() {
        let db = init_test_database();
        seed_session(&db, "t1");
        seed_session(&db, "t2");

        db.append_agent_chat_message("t1", r#"{"a":1}"#).unwrap();
        db.append_agent_chat_message("t2", r#"{"b":2}"#).unwrap();
        db.append_agent_chat_message("t1", r#"{"c":3}"#).unwrap();

        let t1 = db.list_agent_chat_messages("t1");
        assert_eq!(t1, vec![r#"{"a":1}"#.to_string(), r#"{"c":3}"#.to_string()]);
        let t2 = db.list_agent_chat_messages("t2");
        assert_eq!(t2, vec![r#"{"b":2}"#.to_string()]);
    }

    #[test]
    fn agent_chat_messages_cascade_delete_on_session_drop() {
        // Cleanup hygiene: deleting a session row from the dropdown
        // also drops its persisted transcript, freeing disk and
        // hiding the chat from any "leak" of orphan rows.
        let db = init_test_database();
        seed_session(&db, "t");
        db.append_agent_chat_message("t", r#"{"x":1}"#).unwrap();
        db.append_agent_chat_message("t", r#"{"x":2}"#).unwrap();
        assert_eq!(db.list_agent_chat_messages("t").len(), 2);

        db.delete_agent_chat_session("t").unwrap();
        assert!(db.list_agent_chat_messages("t").is_empty());
    }

    #[test]
    fn agent_chat_messages_append_to_unknown_thread_is_silent_noop() {
        // FK violation: parent session row absent. The contract is
        // "best-effort persistence" — the event-bridge loop must not
        // crash on a race where forward_event fires after the user
        // has deleted the session.
        let db = init_test_database();
        let result = db.append_agent_chat_message("ghost", r#"{"x":1}"#);
        assert!(result.is_ok(), "FK violation should be swallowed silently");
        assert!(db.list_agent_chat_messages("ghost").is_empty());
    }

    #[test]
    fn agent_chat_messages_append_surfaces_unrelated_errors() {
        // Only FK_CONSTRAINT is swallowed. Ordinary appends still succeed;
        // the read-only bridge test below exercises a non-FK write failure.
        let db = init_test_database();
        seed_session(&db, "t");
        // Sanity: the happy path still returns Ok on a real row.
        assert!(db.append_agent_chat_message("t", r#"{"ok":true}"#).is_ok());
    }

    // Lives here rather than in agent_chat.rs because forcing a non-FK
    // write failure needs the private connection (`PRAGMA query_only`).
    #[tokio::test]
    async fn provider_event_delivery_surfaces_transcript_write_failure_and_recovers() {
        use crate::agent_provider::{CompletedItem, ProviderRuntimeEvent, ThreadId, TurnId};
        use crate::commands::agent_chat::{
            forward_event, AgentChatChannelRegistry, AgentChatEventPayload, GrokUsageLedgerBridge,
            RunActivityTracker, SubagentTracker, AGENT_CHAT_EVENT,
        };
        use tauri::{Listener, Manager};

        let db = init_test_database();
        seed_session(&db, "t");
        db.conn
            .lock()
            .unwrap()
            .execute_batch("PRAGMA query_only=ON")
            .unwrap();
        let app = tauri::test::mock_app();
        app.manage(db);
        app.manage(AgentChatChannelRegistry::default());
        app.manage(GrokUsageLedgerBridge::default());
        app.manage(SubagentTracker::default());
        app.manage(RunActivityTracker::default());
        app.manage(crate::state::AppStateStore::default());
        let handle = app.handle();
        let warnings = std::sync::Arc::new(Mutex::new(Vec::<AgentChatEventPayload>::new()));
        let captured_warnings = warnings.clone();
        handle.listen(AGENT_CHAT_EVENT, move |event| {
            captured_warnings
                .lock()
                .unwrap()
                .push(serde_json::from_str(event.payload()).unwrap());
        });
        let received = std::sync::Arc::new(Mutex::new(Vec::<AgentChatEventPayload>::new()));
        let captured = received.clone();
        handle.state::<AgentChatChannelRegistry>().attach(
            "t",
            tauri::ipc::Channel::new(move |body| {
                captured.lock().unwrap().push(body.deserialize().unwrap());
                Ok(())
            }),
        );
        let event = ProviderRuntimeEvent::ItemCompleted {
            thread_id: ThreadId("t".into()),
            turn_id: TurnId("turn-1".into()),
            subagent_id: None,
            item: CompletedItem::AssistantText {
                text: "visible but not saved".into(),
            },
        };
        forward_event(handle, event.clone());

        let db = handle.state::<DatabaseStore>();
        assert!(db.list_agent_chat_messages("t").is_empty());
        assert_eq!(
            received.lock().unwrap().len(),
            1,
            "live delivery survives a failed write"
        );
        assert!(received.lock().unwrap()[0].persisted_id.is_none());
        {
            let warnings = warnings.lock().unwrap();
            assert_eq!(
                warnings.len(),
                1,
                "a failed write must warn the user without recursively persisting the warning"
            );
            assert_eq!(warnings[0].thread_id.0, "");
            assert!(
                matches!(&warnings[0].event, ProviderRuntimeEvent::RuntimeWarning {
                thread_id: None, original_payload: Some(details), ..
            } if details["code"] == "transcript_write_failed" && details["thread_id"] == "t"
                && details["error"].as_str().unwrap().contains("readonly"))
            );
        }

        db.conn
            .lock()
            .unwrap()
            .execute_batch("PRAGMA query_only=OFF")
            .unwrap();
        forward_event(handle, event);
        assert_eq!(db.list_agent_chat_messages("t").len(), 1);
        assert!(received.lock().unwrap()[1].persisted_id.is_some());
        assert_eq!(warnings.lock().unwrap().len(), 1);

        // A late event after explicit deletion remains an intentional no-op.
        db.delete_agent_chat_session("t").unwrap();
        forward_event(
            handle,
            ProviderRuntimeEvent::ItemCompleted {
                thread_id: ThreadId("t".into()),
                turn_id: TurnId("turn-1".into()),
                subagent_id: None,
                item: CompletedItem::AssistantText {
                    text: "late event".into(),
                },
            },
        );
        assert_eq!(warnings.lock().unwrap().len(), 1);
    }

    #[test]
    fn migrate_agent_chat_session_moves_messages_to_new_thread() {
        // Silent restart path: the user changes permission_mode mid-
        // conversation. The store-side migrateThreadId carries the
        // transcript forward in memory; the DB-side migration must
        // do the same, otherwise the next list_messages call sees an
        // empty history under the new thread id.
        let db = init_test_database();
        seed_session(&db, "old");
        db.append_agent_chat_message("old", r#"{"i":1}"#).unwrap();
        db.append_agent_chat_message("old", r#"{"i":2}"#).unwrap();

        seed_session(&db, "new");
        db.migrate_agent_chat_session("old", "new").unwrap();

        // Messages now live under "new", and the source row is gone.
        assert!(db.list_agent_chat_messages("old").is_empty());
        let migrated = db.list_agent_chat_messages("new");
        assert_eq!(
            migrated,
            vec![r#"{"i":1}"#.to_string(), r#"{"i":2}"#.to_string()]
        );
        assert!(db.get_agent_chat_session("old").is_none());
    }

    #[test]
    fn collapse_duplicate_agent_chat_sessions_moves_messages_onto_survivor() {
        // The dropdown's "Resume" path produces a new thread_id
        // sharing the original's sdk_session_id. Without the
        // pre-collapse UPDATE on agent_chat_messages, the FK cascade
        // would wipe the historical transcript when the duplicate
        // session row gets dropped — exactly the regression the
        // resume feature is meant to avoid.
        let db = init_test_database();
        {
            let conn = db.conn.lock().unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('oldest', 'sdk-xyz', 'ws', 'claude', '2025-01-01', '2025-01-01')",
                [],
            )
            .unwrap();
            conn.execute(
                "INSERT INTO agent_chat_sessions
                     (thread_id, sdk_session_id, workspace_id, provider, created_at, last_active_at)
                 VALUES ('newest', 'sdk-xyz', 'ws', 'claude', '2025-03-01', '2025-03-01')",
                [],
            )
            .unwrap();
        }
        db.append_agent_chat_message("oldest", r#"{"i":"old1"}"#)
            .unwrap();
        db.append_agent_chat_message("oldest", r#"{"i":"old2"}"#)
            .unwrap();
        db.append_agent_chat_message("newest", r#"{"i":"new1"}"#)
            .unwrap();

        db.collapse_duplicate_agent_chat_sessions("sdk-xyz")
            .unwrap();

        // Survivor "newest" now owns every message; the merged-out
        // row is gone.
        assert!(db.get_agent_chat_session("oldest").is_none());
        assert!(db.list_agent_chat_messages("oldest").is_empty());
        let survivor = db.list_agent_chat_messages("newest");
        // Order across the moved-in rows preserves the insertion id;
        // we don't test exact ordering here (it can interleave by id)
        // but verify count + every payload is present.
        assert_eq!(survivor.len(), 3);
        let joined = survivor.join(",");
        assert!(joined.contains(r#"{"i":"old1"}"#));
        assert!(joined.contains(r#"{"i":"old2"}"#));
        assert!(joined.contains(r#"{"i":"new1"}"#));
    }

    #[test]
    fn agent_chat_messages_supports_large_payloads() {
        // Tool results can carry serialized file contents — ~50KB
        // is plausible. SQLite handles arbitrary TEXT lengths but
        // make sure no hidden truncation crept in via column types.
        let db = init_test_database();
        seed_session(&db, "t");
        let big = format!(r#"{{"data":"{}"}}"#, "x".repeat(50_000));
        db.append_agent_chat_message("t", &big).unwrap();
        let rows = db.list_agent_chat_messages("t");
        assert_eq!(rows.len(), 1);
        assert_eq!(rows[0], big);
    }

    #[test]
    fn agent_chat_messages_high_volume_round_trip() {
        // Sanity: a long conversation (5 turns × ~10 events per
        // turn) round-trips cleanly. Catches any per-row overhead
        // regressions or query-prepare bugs that might surface only
        // at scale.
        let db = init_test_database();
        seed_session(&db, "t");
        for i in 0..500 {
            db.append_agent_chat_message("t", &format!(r#"{{"i":{i}}}"#))
                .unwrap();
        }
        let rows = db.list_agent_chat_messages("t");
        assert_eq!(rows.len(), 500);
        // Ordering is monotonic by insertion.
        for (i, row) in rows.iter().enumerate() {
            assert_eq!(row, &format!(r#"{{"i":{i}}}"#));
        }
    }

    #[test]
    fn agent_chat_messages_delete_for_thread_is_idempotent() {
        let db = init_test_database();
        seed_session(&db, "t");
        db.append_agent_chat_message("t", r#"{"i":1}"#).unwrap();
        db.delete_agent_chat_messages_for_thread("t").unwrap();
        assert!(db.list_agent_chat_messages("t").is_empty());
        // Second call on already-empty thread doesn't error.
        db.delete_agent_chat_messages_for_thread("t").unwrap();
        // Session row is untouched by message-only deletion.
        assert!(db.get_agent_chat_session("t").is_some());
    }

    #[test]
    fn agent_chat_messages_lifecycle_survives_reopen() {
        // End-to-end persistence guarantee: messages written to a
        // file-backed DB are still there after the process restarts.
        // Closes the loop — without this, replay-on-resume would only
        // work within a single session.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("chat.db");

        {
            let conn = open_connection(&path).unwrap();
            create_schema(&conn).unwrap();
            let db = DatabaseStore::from_connection(conn);
            db.upsert_agent_chat_session("t", "ws", Some("/p"), "claude")
                .unwrap();
            db.append_agent_chat_message("t", r#"{"i":1}"#).unwrap();
            db.append_agent_chat_message("t", r#"{"i":2}"#).unwrap();
        }

        let conn = open_connection(&path).unwrap();
        create_schema(&conn).unwrap();
        let db = DatabaseStore::from_connection(conn);
        let rows = db.list_agent_chat_messages("t");
        assert_eq!(
            rows,
            vec![r#"{"i":1}"#.to_string(), r#"{"i":2}"#.to_string()]
        );
    }

    #[test]
    fn tool_result_image_reference_payloads_handle_escaped_keys_and_malformed_rows() {
        let db = DatabaseStore::new_in_memory();
        db.upsert_agent_chat_session("images", "ws", None, "claude")
            .unwrap();
        let attachment = r#"{"type":"user_message","\u0069mages":[{"path":"/img/a.png"}]}"#;
        let retained =
            r#"{"type":"item_completed","item":{"retained_images":[{"path":"/img/b.png"}]}}"#;
        let duplicate = r#"{"type":"user_message","images":null,"images":[{"path":"/img/c.png"}]}"#;
        let nonarray = r#"{"images":"text"}"#;
        for payload in [
            attachment,
            retained,
            duplicate,
            nonarray,
            "malformed",
            r#"{"images":["#,
            r#"{"item":{"content":[{"type":"image","data":"AAAA"}]}}"#,
        ] {
            db.append_agent_chat_message("images", payload).unwrap();
        }
        let mut found = db.list_agent_chat_image_payloads().unwrap();
        found.sort();
        let mut expected = vec![
            attachment.to_string(),
            retained.to_string(),
            duplicate.to_string(),
            nonarray.to_string(),
        ];
        expected.sort();
        assert_eq!(found, expected);
    }

    #[test]
    fn tool_result_images_survive_restart_fork_and_reopened_merge() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("tool-images.db");
        let open = || {
            let conn = open_connection(&path).unwrap();
            create_schema(&conn).unwrap();
            DatabaseStore::from_connection(conn)
        };
        let db = open();
        db.upsert_agent_chat_session("source", "ws", Some("/repo"), "claude")
            .unwrap();
        db.upsert_agent_chat_session("reopened", "ws", Some("/repo"), "claude")
            .unwrap();
        // The opaque provider envelope can retain an older thread id. The
        // reader must derive image ownership from SQLite instead.
        let payload = serde_json::json!({"type":"item_completed", "thread_id":"old-provider-id", "turn_id":"turn",
            "item":{"kind":"tool_result", "tool_use_id":"tool", "is_error":false,
                "content":[{"type":"text","text":"synthetic evidence"},
                    {"type":"image", "source":{"type":"base64", "media_type":"image/png", "data":"A".repeat(40_000)}}]}}).to_string();
        let source_row = db
            .append_agent_chat_message("source", &payload)
            .unwrap()
            .unwrap();
        let source = db.get_agent_chat_session("source").unwrap();
        db.create_agent_chat_fork(&chat_fork::NewChatFork {
            thread_id: "fork",
            source: &source,
            sdk_session_id: "fork-native",
            workspace_id: "ws",
            cwd: "/repo",
            title: "fork",
            cut_before: None,
            image_dirs: None,
        })
        .unwrap();
        let fork_row = db.list_agent_chat_messages_after("fork", None).unwrap()[0].0;
        assert_ne!(source_row, fork_row);
        let fork_payload = db.get_agent_chat_message(fork_row).unwrap();
        assert_eq!(
            serde_json::from_str::<serde_json::Value>(&fork_payload).unwrap()["item"],
            serde_json::from_str::<serde_json::Value>(&payload).unwrap()["item"]
        );
        db.merge_reopened_agent_chat_session("source", "reopened")
            .unwrap();
        drop(db);

        let reopened = open();
        assert_eq!(
            reopened.get_agent_chat_message(source_row).unwrap(),
            payload
        );
        assert_eq!(
            reopened.get_agent_chat_message_with_thread(source_row),
            Some(("reopened".into(), payload))
        );
        assert_eq!(
            reopened.get_agent_chat_message_with_thread(fork_row),
            Some(("fork".into(), fork_payload))
        );
        assert_eq!(
            reopened
                .list_agent_chat_messages_after("reopened", None)
                .unwrap()[0]
                .0,
            source_row
        );
        assert_eq!(
            reopened
                .list_agent_chat_messages_after("fork", None)
                .unwrap()[0]
                .0,
            fork_row
        );
    }

    #[test]
    fn agent_chat_sessions_lifecycle_survives_reopen() {
        // Confirms the migration upgrades a legacy v1 DB cleanly:
        // schema_version starts at 2, and sessions round-trip.
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("chat.db");

        {
            let conn = open_connection(&path).unwrap();
            create_schema(&conn).unwrap();
            let db = DatabaseStore::from_connection(conn);
            db.upsert_agent_chat_session("t", "ws", Some("/p"), "claude")
                .unwrap();
            db.set_agent_chat_title("t", "Persisted").unwrap();
        }

        let conn = open_connection(&path).unwrap();
        create_schema(&conn).unwrap();
        let db = DatabaseStore::from_connection(conn);
        let version: u32 = db
            .conn
            .lock()
            .unwrap()
            .query_row("SELECT version FROM schema_version", [], |row| row.get(0))
            .unwrap();
        assert_eq!(version, SCHEMA_VERSION);
        let rec = db.get_agent_chat_session("t").unwrap();
        assert_eq!(rec.title.as_deref(), Some("Persisted"));
    }

    // ── Hosts CRUD tests ──
    //
    // These exercise the soft-delete + dirty-flag invariants the sync
    // layer relies on. A bug here means hosts silently disappear or
    // duplicate on the user's other devices — much worse than a UI
    // glitch, so the coverage is intentionally thorough.

    #[test]
    fn hosts_insert_and_list() {
        let db = init_test_database();
        assert!(db.list_hosts().is_empty());

        let h = db.insert_host("homelab", "zeus@10.0.0.5").unwrap();
        assert_eq!(h.name, "homelab");
        assert_eq!(h.ssh_target, "zeus@10.0.0.5");
        assert!(
            h.dirty,
            "new rows must be marked dirty so sync picks them up"
        );
        assert!(h.server_id.is_none(), "fresh inserts have no server_id");
        assert!(h.deleted_at.is_none());

        let list = db.list_hosts();
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].id, h.id);
    }

    #[test]
    fn hosts_list_ordered_case_insensitive() {
        let db = init_test_database();
        db.insert_host("zebra", "u@a").unwrap();
        db.insert_host("Apple", "u@b").unwrap();
        db.insert_host("banana", "u@c").unwrap();
        let names: Vec<String> = db.list_hosts().into_iter().map(|h| h.name).collect();
        assert_eq!(names, vec!["Apple", "banana", "zebra"]);
    }

    #[test]
    fn hosts_update_marks_dirty() {
        let db = init_test_database();
        let h = db.insert_host("orig", "old@host").unwrap();
        db.mark_host_synced(&h, Some("srv-1")).unwrap();
        // After mark_synced, the row should be clean.
        let clean = db.list_hosts().into_iter().find(|x| x.id == h.id).unwrap();
        assert!(!clean.dirty);
        assert_eq!(clean.server_id.as_deref(), Some("srv-1"));

        let updated = db.update_host(h.id, "renamed", "new@host").unwrap();
        assert_eq!(updated.name, "renamed");
        assert_eq!(updated.ssh_target, "new@host");
        assert!(updated.dirty, "edits must re-mark the row dirty");
        assert_eq!(
            updated.server_id.as_deref(),
            Some("srv-1"),
            "server_id survives a rename so we update-not-recreate on push"
        );
    }

    #[test]
    fn hosts_update_unknown_id_errors() {
        let db = init_test_database();
        let result = db.update_host(9999, "x", "y");
        assert!(result.is_err());
    }

    #[test]
    fn hosts_delete_is_soft_and_dirty() {
        let db = init_test_database();
        let h = db.insert_host("doomed", "u@h").unwrap();
        db.delete_host(h.id).unwrap();

        // Soft-deleted rows do NOT appear in list_hosts.
        assert!(db.list_hosts().is_empty());

        // But they DO appear in list_hosts_for_sync so the tombstone
        // can be pushed to the server.
        let pending = db.list_hosts_for_sync();
        assert_eq!(pending.len(), 1);
        assert!(pending[0].deleted_at.is_some());
        assert!(
            pending[0].dirty,
            "tombstones must be dirty so the sync layer pushes them"
        );
    }

    #[test]
    fn host_observation_columns_are_local_only() {
        let db = init_test_database();
        let h = db.insert_host("pandora", "u@pandora").unwrap();
        assert!(h.last_seen_at.is_none());
        assert!(h.disk_bytes.is_none());
        assert!(h.disk_measured_at.is_none());
        let find = || db.list_hosts().into_iter().find(|r| r.id == h.id).unwrap();

        // A tick that carried a disk measurement stamps all three.
        db.record_host_seen(h.id, "2026-08-27T10:00:00Z", Some(4096)).unwrap();
        let row = find();
        assert_eq!(row.last_seen_at.as_deref(), Some("2026-08-27T10:00:00Z"));
        assert_eq!(row.disk_bytes, Some(4096));
        assert_eq!(row.disk_measured_at.as_deref(), Some("2026-08-27T10:00:00Z"));

        // A tick without a walk advances last_seen_at only.
        db.record_host_seen(h.id, "2026-08-27T10:01:00Z", None).unwrap();
        let row = find();
        assert_eq!(row.last_seen_at.as_deref(), Some("2026-08-27T10:01:00Z"));
        assert_eq!(row.disk_bytes, Some(4096));
        assert_eq!(row.disk_measured_at.as_deref(), Some("2026-08-27T10:00:00Z"));

        // Observations never dirty the row: nothing here is worth a push.
        db.mark_host_synced(&h, Some("srv-1")).unwrap();
        db.record_host_seen(h.id, "2026-08-27T10:02:00Z", Some(1)).unwrap();
        assert!(!find().dirty);

        // A server pull rewrites the synced fields and leaves the
        // local-only columns untouched.
        db.upsert_host_from_server(
            "srv-1",
            "renamed-elsewhere",
            "u@pandora",
            "2026-01-01T00:00:00Z",
            "2026-08-27T11:00:00Z",
            None,
        )
        .unwrap();
        let row = find();
        assert_eq!(row.name, "renamed-elsewhere");
        assert_eq!(row.last_seen_at.as_deref(), Some("2026-08-27T10:02:00Z"));
        assert_eq!(row.disk_bytes, Some(1));
        assert_eq!(row.disk_measured_at.as_deref(), Some("2026-08-27T10:02:00Z"));

        // The facts go with the row once the tombstone is purged; no
        // separate cleanup is needed.
        db.delete_host(h.id).unwrap();
        let tombstone = db.list_hosts_for_sync().into_iter().find(|r| r.id == h.id).unwrap();
        db.mark_host_synced(&tombstone, None).unwrap();
        db.purge_acknowledged_deletes().unwrap();
        assert!(db.list_hosts_for_sync().iter().all(|r| r.id != h.id));
    }

    #[test]
    fn hosts_delete_unknown_id_errors() {
        let db = init_test_database();
        assert!(db.delete_host(9999).is_err());
    }

    #[test]
    fn hosts_dirty_list_filters_correctly() {
        let db = init_test_database();
        let dirty = db.insert_host("a", "u@a").unwrap();
        let clean = db.insert_host("b", "u@b").unwrap();
        db.mark_host_synced(&clean, Some("srv-b")).unwrap();

        let only_dirty = db.list_dirty_hosts();
        assert_eq!(only_dirty.len(), 1);
        assert_eq!(only_dirty[0].id, dirty.id);
    }

    #[test]
    fn hosts_purge_acknowledged_deletes() {
        let db = init_test_database();
        let h = db.insert_host("temp", "u@t").unwrap();
        db.delete_host(h.id).unwrap();
        // Before mark_synced: still a tombstone, must NOT be purged.
        db.purge_acknowledged_deletes().unwrap();
        assert_eq!(db.list_hosts_for_sync().len(), 1);
        // After mark_synced: tombstone is acknowledged, NOW purge.
        let tombstone = db.list_hosts_for_sync().remove(0);
        db.mark_host_synced(&tombstone, Some("srv-t")).unwrap();
        db.purge_acknowledged_deletes().unwrap();
        assert!(db.list_hosts_for_sync().is_empty());
    }

    #[test]
    fn hosts_upsert_from_server_new_then_update() {
        let db = init_test_database();
        // First sync: server has a row we don't.
        db.upsert_host_from_server(
            "srv-1",
            "from-cloud",
            "user@cloud",
            "2026-05-01 12:00:00",
            "2026-05-01 12:00:00",
            None,
        )
        .unwrap();
        let after_first = db.list_hosts();
        assert_eq!(after_first.len(), 1);
        assert_eq!(after_first[0].server_id.as_deref(), Some("srv-1"));
        assert!(
            !after_first[0].dirty,
            "server-sourced rows must NOT be dirty (they already match the server)"
        );

        // Second sync: server reports a rename. We must update in place,
        // not insert a duplicate.
        db.upsert_host_from_server(
            "srv-1",
            "renamed-from-cloud",
            "user@cloud",
            "2026-05-01 12:00:00",
            "2026-05-02 09:00:00",
            None,
        )
        .unwrap();
        let after_second = db.list_hosts();
        assert_eq!(after_second.len(), 1, "no duplicate row");
        assert_eq!(after_second[0].name, "renamed-from-cloud");

        // Third sync: server marks the row deleted.
        db.upsert_host_from_server(
            "srv-1",
            "renamed-from-cloud",
            "user@cloud",
            "2026-05-01 12:00:00",
            "2026-05-03 09:00:00",
            Some("2026-05-03 09:00:00"),
        )
        .unwrap();
        // list_hosts hides deleted rows; list_hosts_for_sync sees them.
        assert!(db.list_hosts().is_empty());
        let raw = db.list_hosts_for_sync();
        assert_eq!(raw.len(), 1);
        assert!(raw[0].deleted_at.is_some());
    }

    #[test]
    fn hosts_pull_keeps_unpushed_edits_and_deletes() {
        // Sync pulls before it pushes, so the server copy a pull sees
        // predates any local change still waiting to go up.
        let db = init_test_database();
        let edited = db.insert_host("typo", "u@baad").unwrap();
        db.mark_host_synced(&edited, Some("srv-e")).unwrap();
        let removed = db.insert_host("gone", "u@gone").unwrap();
        db.mark_host_synced(&removed, Some("srv-r")).unwrap();

        db.update_host(edited.id, "fixed", "u@good").unwrap();
        db.delete_host(removed.id).unwrap();
        for (sid, name, target) in [("srv-e", "typo", "u@baad"), ("srv-r", "gone", "u@gone")] {
            db.upsert_host_from_server(sid, name, target, "t0", "t0", None)
                .unwrap();
        }

        let rows = db.list_hosts_for_sync();
        assert_eq!(rows.len(), 2, "a skipped row must not be re-inserted");
        let edited_row = rows.iter().find(|r| r.id == edited.id).unwrap();
        assert_eq!(edited_row.ssh_target, "u@good", "the fix survives the pull");
        assert!(edited_row.dirty, "and is still pushed afterwards");
        let removed_row = rows.iter().find(|r| r.id == removed.id).unwrap();
        assert!(removed_row.deleted_at.is_some(), "a removed device stays removed");
        assert!(removed_row.dirty);

        // Once pushed, the server copy applies again.
        db.mark_host_synced(edited_row, None).unwrap();
        db.upsert_host_from_server("srv-e", "renamed-elsewhere", "u@good", "t0", "t1", None)
            .unwrap();
        let row = db.list_hosts().into_iter().find(|r| r.id == edited.id).unwrap();
        assert_eq!(row.name, "renamed-elsewhere");
        assert!(!row.dirty);
    }

    #[test]
    fn hosts_mark_synced_keeps_edits_made_while_in_flight() {
        let db = init_test_database();
        let pushed = db.insert_host("box", "u@old").unwrap();
        // The user edits the row while its POST is in flight.
        db.update_host(pushed.id, "box", "u@new").unwrap();
        db.mark_host_synced(&pushed, Some("srv-1")).unwrap();
        let row = db.list_hosts_for_sync().remove(0);
        assert_eq!(row.server_id.as_deref(), Some("srv-1"), "the next push must PATCH, not POST again");
        assert!(row.dirty, "the newer edit still needs pushing");

        db.mark_host_synced(&row, None).unwrap();
        assert!(!db.list_hosts_for_sync()[0].dirty);
    }

    #[test]
    fn hosts_local_and_remote_coexist_until_paired() {
        // Realistic scenario: user adds a host on their laptop while
        // offline. Meanwhile their desktop synced a different host.
        // Once auth comes back and pull/push run, both rows should
        // coexist with distinct server_ids — no merge collision.
        let db = init_test_database();
        let local = db.insert_host("laptop-only", "u@laptop").unwrap();
        db.upsert_host_from_server(
            "srv-desktop",
            "desktop-only",
            "u@desktop",
            "2026-05-01 12:00:00",
            "2026-05-01 12:00:00",
            None,
        )
        .unwrap();
        let list = db.list_hosts();
        assert_eq!(list.len(), 2);
        // Pretend the local row got pushed; mark it synced.
        db.mark_host_synced(&local, Some("srv-laptop")).unwrap();
        // Now both rows have distinct server_ids.
        let mut sids: Vec<String> = db
            .list_hosts()
            .into_iter()
            .filter_map(|h| h.server_id)
            .collect();
        sids.sort();
        assert_eq!(
            sids,
            vec!["srv-desktop".to_string(), "srv-laptop".to_string()]
        );
    }

    // ── Automations ──

    fn sample_automation(name: &str) -> AutomationInput {
        AutomationInput {
            name: name.to_string(),
            prompt: "Triage open issues".to_string(),
            agent: "claude".to_string(),
            schedule: "DTSTART:20260101T090000Z\nRRULE:FREQ=DAILY".to_string(),
            timezone: "UTC".to_string(),
            host_id: None,
            project_path: Some("/home/user/repo".to_string()),
            project_remote: None,
            retention_limit: 10,
            trigger_type: None,
        }
    }

    #[test]
    fn automation_crud() {
        let db = init_test_database();
        assert_eq!(db.list_automations().len(), 0);

        let created = db
            .insert_automation(&sample_automation("Daily triage"))
            .unwrap();
        assert_eq!(created.name, "Daily triage");
        assert!(created.enabled, "new automations default to enabled");
        assert_eq!(created.retention_limit, 10);
        assert!(created.dirty, "a fresh insert is dirty until synced");
        assert!(
            created.next_run_at.is_none(),
            "next_run_at is derived state set by the command layer, not the insert"
        );

        let fetched = db.get_automation(created.id).unwrap();
        assert_eq!(fetched.prompt, "Triage open issues");
        assert_eq!(db.list_automations().len(), 1);

        let mut edit = sample_automation("Daily triage");
        edit.prompt = "Triage and label issues".to_string();
        let updated = db.update_automation(created.id, &edit).unwrap();
        assert_eq!(updated.prompt, "Triage and label issues");

        // Soft-delete drops it from both `list` and `get`.
        db.delete_automation(created.id).unwrap();
        assert_eq!(db.list_automations().len(), 0);
        assert!(db.get_automation(created.id).is_none());

        // A soft-deleted automation can no longer be updated.
        assert!(db.update_automation(created.id, &edit).is_err());
    }

    #[test]
    fn automation_enabled_toggle() {
        let db = init_test_database();
        let a = db
            .insert_automation(&sample_automation("Nightly build"))
            .unwrap();
        assert!(a.enabled);

        let paused = db.set_automation_enabled(a.id, false).unwrap();
        assert!(!paused.enabled);

        let resumed = db.set_automation_enabled(a.id, true).unwrap();
        assert!(resumed.enabled);
    }

    #[test]
    fn automation_next_run_is_settable_and_clearable() {
        let db = init_test_database();
        let a = db
            .insert_automation(&sample_automation("Weekly report"))
            .unwrap();

        db.set_automation_next_run(a.id, Some("2026-02-01T09:00:00+00:00"))
            .unwrap();
        assert_eq!(
            db.get_automation(a.id).unwrap().next_run_at.as_deref(),
            Some("2026-02-01T09:00:00+00:00")
        );

        db.set_automation_next_run(a.id, None).unwrap();
        assert!(db.get_automation(a.id).unwrap().next_run_at.is_none());
    }

    #[test]
    fn automation_run_insert_is_idempotent_per_minute() {
        let db = init_test_database();
        let a = db
            .insert_automation(&sample_automation("Hourly sync"))
            .unwrap();

        let first = db
            .record_automation_run(a.id, "running", "2026-01-01T09:00:00Z", None, None)
            .unwrap();
        assert!(first.is_some());

        // A re-delivered fire for the same minute is a no-op.
        let dup = db
            .record_automation_run(a.id, "running", "2026-01-01T09:00:00Z", None, None)
            .unwrap();
        assert!(dup.is_none());

        // A different minute is a distinct run.
        let next = db
            .record_automation_run(a.id, "running", "2026-01-01T10:00:00Z", None, None)
            .unwrap();
        assert!(next.is_some());

        assert_eq!(db.list_automation_runs(a.id, 10).len(), 2);
    }

    #[test]
    fn automation_run_lifecycle_reaches_a_terminal_state() {
        let db = init_test_database();
        let a = db
            .insert_automation(&sample_automation("Deploy check"))
            .unwrap();

        let run = db
            .record_automation_run(a.id, "scheduled", "2026-03-01T08:00:00Z", Some(1), None)
            .unwrap()
            .unwrap();
        assert_eq!(run.status, "scheduled");
        assert!(run.started_at.is_none());

        db.mark_automation_run_started(run.id).unwrap();
        db.finish_automation_run(
            run.id,
            "succeeded",
            Some("ws-42"),
            Some("automation-deploy-check-20260301-080000"),
            None,
            None,
        )
        .unwrap();

        let runs = db.list_automation_runs(a.id, 10);
        assert_eq!(runs.len(), 1);
        let finished = &runs[0];
        assert_eq!(finished.status, "succeeded");
        assert!(finished.started_at.is_some());
        assert!(finished.finished_at.is_some());
        assert_eq!(finished.workspace_id.as_deref(), Some("ws-42"));
        assert_eq!(
            finished.branch.as_deref(),
            Some("automation-deploy-check-20260301-080000")
        );
    }

    #[test]
    fn automation_runs_are_listed_newest_fire_first() {
        let db = init_test_database();
        let a = db
            .insert_automation(&sample_automation("Ordering"))
            .unwrap();
        db.record_automation_run(a.id, "succeeded", "2026-01-01T09:00:00Z", None, None)
            .unwrap();
        db.record_automation_run(a.id, "succeeded", "2026-01-03T09:00:00Z", None, None)
            .unwrap();
        db.record_automation_run(a.id, "succeeded", "2026-01-02T09:00:00Z", None, None)
            .unwrap();

        let runs = db.list_automation_runs(a.id, 10);
        let order: Vec<&str> = runs.iter().map(|r| r.scheduled_for.as_str()).collect();
        assert_eq!(
            order,
            vec![
                "2026-01-03T09:00:00Z",
                "2026-01-02T09:00:00Z",
                "2026-01-01T09:00:00Z",
            ]
        );
    }

    #[test]
    fn reconcile_stale_runs_fails_only_non_terminal_runs() {
        let db = init_test_database();
        let a = db
            .insert_automation(&sample_automation("Reconcile"))
            .unwrap();
        let scheduled = db
            .record_automation_run(a.id, "scheduled", "2026-01-01T09:00:00Z", None, None)
            .unwrap()
            .unwrap();
        let running = db
            .record_automation_run(a.id, "running", "2026-01-01T10:00:00Z", None, None)
            .unwrap()
            .unwrap();
        let done = db
            .record_automation_run(a.id, "succeeded", "2026-01-01T11:00:00Z", None, None)
            .unwrap()
            .unwrap();

        // A ceiling far in the future makes every run older than it.
        let reconciled = db.reconcile_stale_runs("2999-01-01T00:00:00Z");
        assert_eq!(reconciled, 2, "only the two non-terminal runs are stale");

        let runs = db.list_automation_runs(a.id, 10);
        let status = |id: i64| runs.iter().find(|r| r.id == id).unwrap().status.clone();
        assert_eq!(status(scheduled.id), "failed");
        assert_eq!(status(running.id), "failed");
        assert_eq!(status(done.id), "succeeded", "terminal runs are untouched");
    }

    #[test]
    fn reconcile_stale_runs_leaves_recent_runs_alone() {
        let db = init_test_database();
        let a = db.insert_automation(&sample_automation("Recent")).unwrap();
        db.record_automation_run(a.id, "running", "2026-01-01T09:00:00Z", None, None)
            .unwrap();
        // A ceiling in the distant past — the run's created_at (now) is
        // newer, so nothing is stale.
        assert_eq!(db.reconcile_stale_runs("2000-01-01T00:00:00Z"), 0);
        assert_eq!(db.list_automation_runs(a.id, 10)[0].status, "running");
    }

    #[test]
    fn reconcile_stale_runs_compares_mixed_timestamp_formats() {
        // `created_at` is stored in SQLite's `'YYYY-MM-DD HH:MM:SS'`
        // form, while the real callers pass an RFC 3339 ceiling
        // (`now - 6h`). A raw string `<` would compare the space
        // against the `T` at offset 10 and wrongly judge a run from
        // earlier *today* as stale. The previous tests used year-2000
        // and year-2999 ceilings, where the year differs first and
        // hides the bug — this one uses a same-day ceiling so only
        // correct `datetime()` normalisation passes it.
        let db = init_test_database();
        let a = db
            .insert_automation(&sample_automation("MixedFmt"))
            .unwrap();
        db.record_automation_run(a.id, "running", "2026-01-01T09:00:00Z", None, None)
            .unwrap();
        let ceiling = (chrono::Utc::now() - chrono::Duration::hours(1)).to_rfc3339();
        assert_eq!(
            db.reconcile_stale_runs(&ceiling),
            0,
            "a run created moments ago is newer than a ceiling one hour back"
        );
        assert_eq!(db.list_automation_runs(a.id, 10)[0].status, "running");
    }

    #[test]
    fn service_tier_legacy_read_roundtrip_and_thread_migration() {
        let db = init_test_database();
        db.upsert_agent_chat_session("old", "ws", None, "codex")
            .unwrap();
        db.set_agent_chat_sdk_session_id("old", "sdk-tier").unwrap();
        db.conn
            .lock()
            .unwrap()
            .execute(
                "UPDATE agent_chat_sessions SET fast_mode = 1 WHERE thread_id = 'old'",
                [],
            )
            .unwrap();
        assert_eq!(
            db.get_agent_chat_session("old").unwrap().service_tier,
            "fast"
        );
        db.update_agent_chat_session_config(
            "old",
            &AgentChatSessionConfig {
                service_tier: Some("ultrafast".into()),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(
            db.list_agent_chat_sessions("ws", None, 10)[0].service_tier,
            "ultrafast"
        );
        db.upsert_agent_chat_session("new", "ws", None, "codex")
            .unwrap();
        db.migrate_agent_chat_session("old", "new").unwrap();
        assert_eq!(
            db.get_agent_chat_session("new").unwrap().service_tier,
            "ultrafast"
        );
        db.update_agent_chat_session_config(
            "new",
            &AgentChatSessionConfig {
                service_tier: Some("flex".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let flexible = db.get_agent_chat_session("new").unwrap();
        assert_eq!(flexible.service_tier, "flex");
        assert!(!flexible.fast_mode);
        db.update_agent_chat_session_config(
            "new",
            &AgentChatSessionConfig {
                service_tier: Some("default".into()),
                ..Default::default()
            },
        )
        .unwrap();
        let record = db.get_agent_chat_session("new").unwrap();
        assert_eq!(record.service_tier, "default");
        assert!(!record.fast_mode);
    }

    #[test]
    fn service_tier_survives_duplicate_session_collapse() {
        let db = init_test_database();
        for thread in ["old", "new"] {
            db.upsert_agent_chat_session(thread, "ws", None, "codex")
                .unwrap();
            db.set_agent_chat_sdk_session_id(thread, "sdk-tier")
                .unwrap();
        }
        db.update_agent_chat_session_config(
            "old",
            &AgentChatSessionConfig {
                service_tier: Some("ultrafast".into()),
                ..Default::default()
            },
        )
        .unwrap();
        db.conn.lock().unwrap().execute("UPDATE agent_chat_sessions SET last_active_at = '2099-01-01' WHERE thread_id = 'new'", []).unwrap();
        db.collapse_duplicate_agent_chat_sessions("sdk-tier")
            .unwrap();
        assert_eq!(
            db.get_agent_chat_session("new").unwrap().service_tier,
            "ultrafast"
        );
    }

    #[test]
    fn service_tier_legacy_choices_remain_authoritative_when_aliases_merge() {
        for (fast, expected) in [(false, "default"), (true, "fast")] {
            let db = init_test_database();
            for thread in ["legacy", "target", "old-duplicate", "new-duplicate"] {
                db.upsert_agent_chat_session(thread, "ws", None, "codex")
                    .unwrap();
            }
            for thread in ["target", "old-duplicate"] {
                db.update_agent_chat_session_config(
                    thread,
                    &AgentChatSessionConfig {
                        service_tier: Some("ultrafast".into()),
                        ..Default::default()
                    },
                )
                .unwrap();
            }
            // Reproduce rows saved by the boolean-only client: the new
            // column is absent, but Standard/Fast was explicitly selected.
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE agent_chat_sessions SET fast_mode = ?1, service_tier = NULL
                 WHERE thread_id IN ('legacy', 'new-duplicate')",
                    params![i64::from(fast)],
                )
                .unwrap();
            db.migrate_agent_chat_session("legacy", "target").unwrap();
            assert_eq!(
                db.get_agent_chat_session("target").unwrap().service_tier,
                expected
            );
            for thread in ["old-duplicate", "new-duplicate"] {
                db.set_agent_chat_sdk_session_id(thread, "shared-tier-sdk")
                    .unwrap();
            }
            db.conn
                .lock()
                .unwrap()
                .execute(
                    "UPDATE agent_chat_sessions SET last_active_at = '2099-01-01'
                 WHERE thread_id = 'new-duplicate'",
                    [],
                )
                .unwrap();
            db.collapse_duplicate_agent_chat_sessions("shared-tier-sdk")
                .unwrap();
            let record = db.get_agent_chat_session("new-duplicate").unwrap();
            assert_eq!(record.service_tier, expected);
            assert_eq!(record.fast_mode, fast);
        }
    }

}
