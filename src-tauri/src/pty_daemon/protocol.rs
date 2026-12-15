//! Wire protocol between the Tauri app and the `codemux pty-daemon`
//! subprocess.
//!
//! The protocol is **JSON-lines** over a stream socket: each message is a
//! single JSON value terminated by `\n`. This is intentionally slow and easy
//! to debug — we trade per-byte performance for being able to `nc` the socket
//! and read messages by hand. PTY data payloads are base64-encoded so they
//! survive line-framing without binary-safe escaping.
//!
//! There are two logical channels multiplexed over one TCP-style stream:
//!
//! 1. **Request/response** — the client sends a `ClientRequest`, the daemon
//!    sends back exactly one `ServerResponse` keyed on `request_id`.
//! 2. **Output stream** — after a successful `Attach`, the daemon pushes
//!    `ServerEvent::Output` frames for that session until the client sends
//!    `Detach` or the connection drops.
//!
//! Each Tauri-side `PtyDaemonClient` owns one socket connection; the daemon
//! demuxes by `request_id` and `session_id`.

use serde::{Deserialize, Serialize};
use uuid::Uuid;

/// Daemon wire-protocol version. Bumped when the message shape changes in a
/// backwards-incompatible way. Adoption on startup compares this against the
/// running daemon's reported version and force-restarts on mismatch.
///
/// v2: added `SetFlowPaused` request + `FlowPaused` response (terminal
/// output flow control). A v1 daemon doesn't understand the pause frame, so
/// the supervisor must respawn it rather than silently no-op backpressure.
pub const PROTOCOL_VERSION: u32 = 2;

pub const GUARDED_SHELLS_SUPPORTED: bool = cfg!(unix);
pub const PREPARED_SPAWN_SUPPORTED: bool = cfg!(unix);

/// Request from the Tauri app to the daemon. Every request carries a
/// `request_id` so the client can correlate responses without ordering
/// guarantees.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ClientRequest {
    Hello { request_id: u64 },

    Spawn {
        request_id: u64,
        session_id: String,
        workspace_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        shell_id: Option<Uuid>,
        argv: Vec<String>,
        /// Working directory for the child. Must exist on the daemon's
        /// filesystem (daemon and Tauri share `$HOME`).
        cwd: String,
        env: Vec<(String, String)>,
        rows: u16,
        cols: u16,
    },

    PrepareOwnedSpawn {
        request_id: u64,
        session_id: String,
        shell_id: Uuid,
    },

    SpawnOwned {
        request_id: u64,
        session_id: String,
        shell_id: Uuid,
        workspace_id: String,
        argv: Vec<String>,
        cwd: String,
        env: Vec<(String, String)>,
        rows: u16,
        cols: u16,
    },

    Attach {
        request_id: u64,
        session_id: String,
    },

    AttachOwned {
        request_id: u64,
        session_id: String,
        shell_id: Uuid,
    },

    Detach {
        request_id: u64,
        session_id: String,
    },

    Write {
        request_id: u64,
        session_id: String,
        data_b64: String,
    },

    Resize {
        request_id: u64,
        session_id: String,
        rows: u16,
        cols: u16,
    },

    /// Kill the PTY's process group (SIGKILL via killpg, same as the
    /// in-process path uses today). The session entry is removed from
    /// the daemon's session map.
    Close {
        request_id: u64,
        session_id: String,
    },

    CloseOwned {
        request_id: u64,
        session_id: String,
        shell_id: Uuid,
    },

    List { request_id: u64 },

    Shutdown { request_id: u64 },

    /// Pause or resume the daemon's read loop for a session (terminal output
    /// flow control). When `paused=true` the daemon stops draining the PTY
    /// master fd, so the child's `write()` blocks once the kernel PTY buffer
    /// fills — real, kernel-level backpressure all the way to the producer.
    ///
    /// The Tauri app sends `paused=true` when its renderer-side xterm write
    /// queue is backed up (a fast producer is outrunning the terminal's
    /// parser) and `paused=false` once that queue drains. Idempotent.
    ///
    /// Fail-safe: the daemon auto-clears the paused flag on the next `Attach`
    /// and on `Close`, plus a max-park backstop in the read loop, so a
    /// crashed or wedged client can never leave a PTY paused forever.
    SetFlowPaused {
        request_id: u64,
        session_id: String,
        paused: bool,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerResponse {
    Hello {
        request_id: u64,
        protocol_version: u32,
        daemon_pid: u32,
        daemon_version: String,
        #[serde(default)]
        host_claude_plugin: bool,
        #[serde(default)]
        guarded_shells: bool,
        #[serde(default)]
        prepared_spawn: bool,
    },
    SpawnPrepared {
        request_id: u64,
    },
    Spawned {
        request_id: u64,
        session_id: String,
        pid: u32,
    },
    Attached {
        request_id: u64,
        session_id: String,
    },
    Detached {
        request_id: u64,
        session_id: String,
    },
    Written {
        request_id: u64,
    },
    Resized {
        request_id: u64,
    },
    Closed {
        request_id: u64,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachment_id: Option<u64>,
    },
    Listed {
        request_id: u64,
        sessions: Vec<DaemonSessionInfo>,
    },
    ShuttingDown {
        request_id: u64,
    },
    FlowPaused {
        request_id: u64,
    },
    Error {
        request_id: u64,
        message: String,
    },
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum ServerEvent {
    Output {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachment_id: Option<u64>,
        data_b64: String,
    },
    Exited {
        session_id: String,
        #[serde(default, skip_serializing_if = "Option::is_none")]
        attachment_id: Option<u64>,
        exit_code: i32,
    },
}

/// One row in the `Listed` response. Carries everything the Tauri app
/// needs to restore a `TerminalSession` entry after a restart.
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct DaemonSessionInfo {
    pub session_id: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub shell_id: Option<Uuid>,
    pub workspace_id: String,
    pub pid: u32,
    pub argv: Vec<String>,
    pub cwd: String,
    pub rows: u16,
    pub cols: u16,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "frame", rename_all = "snake_case")]
pub enum Frame {
    Response(ServerResponse),
    Event(ServerEvent),
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn hello_from_an_older_daemon_reads_as_no_host_plugin() {
        let old = r#"{"type":"hello","request_id":1,"protocol_version":2,"daemon_pid":7,"daemon_version":"0.26.2"}"#;
        match serde_json::from_str::<ServerResponse>(old).unwrap() {
            ServerResponse::Hello { host_claude_plugin, guarded_shells, prepared_spawn, daemon_version, .. } => {
                assert!(!guarded_shells);
                assert!(!prepared_spawn);
                assert!(!host_claude_plugin);
                assert_eq!(daemon_version, "0.26.2");
            }
            other => panic!("{other:?}"),
        }
    }
}
