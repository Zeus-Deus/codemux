//! Push / pull workspace to a remote host.
//!
//! `push_workspace` rsyncs the local worktree to the remote, mirroring the
//! `~/.codemux/worktrees/<repo>/<branch>` layout exactly so agents see an
//! identical filesystem on either side. The local sessions are torn down;
//! the user reopens them on the remote (adapter-aware agents like
//! Claude Code auto-resume via `--continue` / `--resume`).
//!
//! `pull_workspace_back` does the reverse: rsync back any work done on the
//! remote, shut down the remote daemon, close the tunnel, clear host_id.
//!
//! Why rsync and not a fancier sync layer:
//! - Already on every Unix-y system, no extra binary to install
//! - Smart about deltas (only transfers changed files)
//! - Easy to reason about (one process, one direction)
//! - The user can run the exact command by hand to debug
//!
//! What's intentionally NOT here:
//! - Live PTY migration across the network. Agents are interrupted on
//!   push; they resume cleanly via the existing adapter system. This is
//!   the same "stop-sync-restart" model the persistent-agent doc
//!   describes for the local case.

#![cfg(unix)]

use serde::Serialize;
use std::path::Path;
use std::time::Duration;
use tokio::process::Command;
use tokio::time::timeout;

use super::exec::{rsync_transport, validate_ssh_target, verified_ssh_command};
use super::pulled_repo::PullStaging;

/// Outcome of a push attempt. Serializable so it crosses the Tauri IPC
/// boundary for the workspace push button.
#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PushResult {
    /// Worktree transferred and the remote workspace path is ready.
    /// `remote_path` is what the daemon should `cd` into.
    Pushed {
        remote_path: String,
        rsync_summary: String,
    },
    /// Rsync failed. `reason` is captured stderr so the user can debug.
    RsyncFailed { reason: String },
    /// SSH could not reach the host, or the prepare step (mkdir) failed.
    /// Wraps the underlying error verbatim.
    HostUnreachable { reason: String },
    /// The local worktree path doesn't exist (corrupted state, deleted
    /// directory). Doesn't try to push.
    LocalNotFound { path: String },
}

#[derive(Debug, Clone, Serialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum PullResult {
    Pulled {
        local_path: String,
        rsync_summary: String,
    },
    RsyncFailed { reason: String },
    HostUnreachable { reason: String },
    RemoteNotFound { path: String },
}

pub struct PushOptions<'a> {
    pub ssh_target: &'a str,
    /// Absolute local path of the worktree to push.
    pub local_worktree: &'a Path,
    /// The remote-side path the worktree should land at. The desktop
    /// computes this from the same convention codemux uses locally
    /// (`~/.codemux/worktrees/<project>/<branch>`) so the agents inside
    /// see identical paths on either side.
    pub remote_path: &'a str,
    /// Per-step timeout. The mkdir is fast; the rsync can be slow for
    /// large worktrees. We use the same timeout for both for simplicity;
    /// 10 minutes covers nearly any realistic worktree.
    pub step_timeout: Duration,
}

impl<'a> PushOptions<'a> {
    pub fn new(
        ssh_target: &'a str,
        local_worktree: &'a Path,
        remote_path: &'a str,
    ) -> Self {
        Self {
            ssh_target,
            local_worktree,
            remote_path,
            step_timeout: Duration::from_secs(600),
        }
    }
}

pub struct PullOptions<'a> {
    pub ssh_target: &'a str,
    pub remote_path: &'a str,
    pub local_worktree: &'a Path,
    pub step_timeout: Duration,
}

impl<'a> PullOptions<'a> {
    pub fn new(
        ssh_target: &'a str,
        remote_path: &'a str,
        local_worktree: &'a Path,
    ) -> Self {
        Self {
            ssh_target,
            remote_path,
            local_worktree,
            step_timeout: Duration::from_secs(600),
        }
    }

    /// Authenticate the host and confirm this source before the caller
    /// stops chat sessions or creates any local transfer files.
    pub(crate) async fn verify_source(self) -> Result<VerifiedPull<'a>, PullResult> {
        if let Err(reason) = validate_ssh_target(self.ssh_target) {
            return Err(PullResult::HostUnreachable { reason });
        }
        // Refuse a path or target rsync would read differently from this
        // preflight before contacting the host.
        if !is_transfer_safe_remote_path(self.remote_path) {
            return Err(PullResult::RsyncFailed {
                reason: unsafe_remote_path_reason(self.remote_path),
            });
        }
        if let Err(reason) = rsync_ssh_target(self.ssh_target) {
            return Err(PullResult::RsyncFailed { reason });
        }

        // Distinguish missing directories from transport failures by an
        // explicit sentinel. Never run rsync --delete against an unconfirmed
        // directory.
        let remote_check = match verified_ssh_command(self.ssh_target, 10).await {
            Ok(mut command) => {
                run_capture_with_timeout(
                    command.arg(format!(
                        "if test -d {} ; then echo CMX_REMOTE_DIR_OK ; else echo CMX_REMOTE_DIR_MISSING ; fi",
                        shell_escape(self.remote_path)
                    )),
                    self.step_timeout,
                )
                .await
            }
            Err(error) => Err(format!("SSH route check failed: {error}")),
        };
        match remote_check {
            Ok(stdout) if stdout.lines().any(|line| line == "CMX_REMOTE_DIR_MISSING") => {
                Err(PullResult::RemoteNotFound {
                    path: self.remote_path.to_string(),
                })
            }
            Ok(stdout) if stdout.lines().any(|line| line == "CMX_REMOTE_DIR_OK") => {
                Ok(VerifiedPull(self))
            }
            Ok(stdout) => Err(PullResult::HostUnreachable {
                reason: format!(
                    "remote_check returned unexpected output: {}",
                    stdout.trim()
                ),
            }),
            Err(reason) => Err(PullResult::HostUnreachable {
                reason: format!("remote_check failed: {reason}"),
            }),
        }
    }
}

/// A selected pull source whose path was checked over verified SSH.
pub(crate) struct VerifiedPull<'a>(PullOptions<'a>);

/// Build the rsync argv for `push`. Extracted for unit testing — getting
/// the trailing-slash semantics wrong is the kind of bug that silently
/// nests directories one level deep on the remote.
pub fn build_push_rsync_argv(opts: &PushOptions<'_>) -> Result<Vec<String>, String> {
    let mut local = opts.local_worktree.to_string_lossy().to_string();
    // Trailing slash makes rsync copy CONTENTS into the target, not the
    // directory itself. Without this `homelab:/path/branch/` we'd end up
    // with `homelab:/path/branch/branch/`.
    if !local.ends_with('/') {
        local.push('/');
    }
    let remote_spec = format!("{}:{}/", rsync_ssh_target(opts.ssh_target)?, opts.remote_path);
    Ok(vec![
        // -a = archive (recursive + preserve perms/times/owner/group)
        // -z = compress in transit (worth it for source code)
        // --partial = resume interrupted transfers on retry
        // --human-readable = friendlier --stats output
        "-az".into(),
        "--partial".into(),
        "--human-readable".into(),
        // --delete makes the remote MIRROR the local — files removed
        // locally also disappear remotely. Without this, a stale build
        // artifact removed locally would haunt the remote forever.
        "--delete".into(),
        // Exclude the few things we never want to ship: git's lock
        // files (transient, source of races), and the codemux scrollback
        // cache (~/.local/share/codemux is symlinked from the workspace
        // in some setups; never the right thing to copy).
        "--exclude=.git/index.lock".into(),
        "--exclude=.git/COMMIT_EDITMSG.swp".into(),
        // Skip the noisy stuff every modern project has. The user can
        // override with a `.codemuxignore` (matched by rsync's
        // `--filter`) — TODO when someone asks.
        "--exclude=node_modules/".into(),
        "--exclude=target/".into(),
        "--exclude=dist/".into(),
        "--exclude=.next/".into(),
        // Require the same verified host key as the SSH preflight.
        "-e".into(),
        rsync_transport(),
        local,
        remote_spec,
    ])
}

/// Directories a pull never copies from the host, at any depth. What is in
/// them locally stays local, so the pulled-repository check skips them.
pub(crate) const PULL_EXCLUDED_DIRS: &[&str] = &["node_modules", "target", "dist", ".next"];

/// Paths a pull neither copies from the host nor deletes in the destination.
/// Hooks are among them, for the checkout and its submodules: a host's hooks
/// never arrive, and the destination keeps its own.
fn pull_exclude_args() -> Vec<String> {
    let mut args: Vec<String> = vec![
        "--exclude=.git/index.lock".into(),
        "--exclude=.git/COMMIT_EDITMSG.swp".into(),
        "--exclude=.git/hooks/".into(),
        "--exclude=.git/modules/**/hooks/".into(),
    ];
    args.extend(PULL_EXCLUDED_DIRS.iter().map(|dir| format!("--exclude={dir}/")));
    args
}

/// Directory operand rsync reads as "the contents of".
fn dir_contents(path: &Path) -> String {
    let mut path = path.to_string_lossy().to_string();
    if !path.ends_with('/') {
        path.push('/');
    }
    path
}

/// Mirror of `build_push_rsync_argv` for the reverse direction. The copy
/// lands in `staging`, never in the destination; files unchanged from the
/// destination (`opts.local_worktree`, absolute) are hard-linked from it
/// instead of transferred.
pub fn build_pull_rsync_argv(opts: &PullOptions<'_>, staging: &Path) -> Result<Vec<String>, String> {
    let remote_spec = format!("{}:{}/", rsync_ssh_target(opts.ssh_target)?, opts.remote_path);
    let mut argv: Vec<String> = vec![
        "-az".into(),
        "--partial".into(),
        "--human-readable".into(),
        "--delete".into(),
        format!("--link-dest={}", opts.local_worktree.to_string_lossy()),
    ];
    argv.extend(pull_exclude_args());
    argv.extend(["-e".into(), rsync_transport(), remote_spec, dir_contents(staging)]);
    Ok(argv)
}

/// Local rsync that publishes a sanitized staged tree to the destination.
/// `--delete` with the pull's excludes mirrors the tree while leaving what a
/// pull never copies in place, as a direct pull would. New files are
/// hard-linked from the staged tree (`--link-dest`, absolute) rather than
/// copied; rsync replaces destination files by rename and never writes into
/// one, so the destination's existing inodes are left as they were.
fn build_publish_rsync_argv(staging: &Path, local: &Path) -> Vec<String> {
    let mut argv: Vec<String> = vec![
        "-a".into(),
        "--delete".into(),
        format!("--link-dest={}", staging.to_string_lossy()),
    ];
    argv.extend(pull_exclude_args());
    argv.extend([dir_contents(staging), dir_contents(local)]);
    argv
}

/// Keep rsync's destination in SSH path mode. Rsync parses a slash before the
/// host separator as a local path and a second colon as a daemon module. An
/// IPv6 literal needs brackets in rsync's spec but not in `ssh`'s argv.
pub(crate) fn rsync_ssh_target(target: &str) -> Result<String, String> {
    crate::ssh::exec::validate_ssh_target(target)?;
    let (user, host) = match target.split_once('@') {
        Some((user, host)) if !user.is_empty() && !host.contains('@') => (Some(user), host),
        Some(_) => return Err(format!("refusing SSH target {target:?}: invalid user or host")),
        None => (None, target),
    };
    let safe_name = |name: &str| {
        !name.is_empty()
            && name.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-' | b'+')
            })
    };
    if host.is_empty()
        || host.starts_with('-')
        || user.is_some_and(|user| !safe_name(user))
        || (!host.contains(':') && !safe_name(host))
    {
        return Err(format!("refusing SSH target {target:?}: invalid user or host"));
    }
    if host.contains(':') {
        if host.parse::<std::net::Ipv6Addr>().is_err() {
            return Err(format!("refusing SSH target {target:?}: colon must be an IPv6 address"));
        }
        return Ok(match user {
            Some(user) => format!("{user}@[{host}]"),
            None => format!("[{host}]"),
        });
    }
    Ok(target.to_string())
}

/// Whether `path` can be handed to the remote host as an rsync path. Older
/// rsync (before 3.2.4, still common on servers and macOS) passes the remote
/// path through the remote shell unquoted, so anything that shell would
/// interpret is refused instead of transferred, and so is whitespace, which
/// that rsync would split into separate paths so the transfer could address a
/// different directory than the quoted preflight checked. A leading `~/` (or a
/// bare `~`) stays allowed for the remote home. Codemux's own remote paths
/// (`~/.codemux/worktrees/<project>/<branch>`) never need anything else.
pub(crate) fn is_transfer_safe_remote_path(path: &str) -> bool {
    // rsync interprets `host::module` differently from `host:/directory`.
    // Require a directory operand as well as shell-safe characters so the
    // transfer names the same path as the SSH preflight.
    if !path.starts_with('/') && !path.starts_with("~/") && path != "~" {
        return false;
    }
    let body = path
        .strip_prefix("~/")
        .or_else(|| (path == "~").then_some(""))
        .unwrap_or(path);
    body.chars().all(|c| {
            c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '/' | '@' | '+' | ',' | ':' | '=' | '%' | '-')
        })
}

pub(crate) fn unsafe_remote_path_reason(path: &str) -> String {
    format!("refusing remote path {path:?}: expected an absolute or ~/ path with no shell syntax or whitespace")
}

/// Push the worktree to the remote host.
pub async fn push_workspace(opts: PushOptions<'_>) -> PushResult {
    if let Err(reason) = validate_ssh_target(opts.ssh_target) {
        return PushResult::HostUnreachable { reason };
    }
    if !is_transfer_safe_remote_path(opts.remote_path) {
        return PushResult::RsyncFailed { reason: unsafe_remote_path_reason(opts.remote_path) };
    }
    let argv = match build_push_rsync_argv(&opts) {
        Ok(argv) => argv,
        Err(reason) => return PushResult::RsyncFailed { reason },
    };
    if !opts.local_worktree.exists() {
        return PushResult::LocalNotFound {
            path: opts.local_worktree.display().to_string(),
        };
    }

    // Pre-create the remote directory so rsync's first transfer doesn't
    // race against a missing parent. mkdir -p is idempotent.
    let mkdir = match verified_ssh_command(opts.ssh_target, 10).await {
        Ok(mut command) => {
            run_with_timeout(
                command.arg(format!("mkdir -p {}", shell_escape(opts.remote_path))),
                opts.step_timeout,
            )
            .await
        }
        Err(error) => Err(format!("SSH route check failed: {error}")),
    };
    if let Err(reason) = mkdir {
        return PushResult::HostUnreachable {
            reason: format!("mkdir failed: {reason}"),
        };
    }

    // Actual rsync.
    let mut cmd = Command::new("rsync");
    for arg in &argv {
        cmd.arg(arg);
    }
    let result = run_capture_with_timeout(&mut cmd, opts.step_timeout).await;
    let pushed = match result {
        Ok(stdout) => PushResult::Pushed {
            remote_path: opts.remote_path.to_string(),
            rsync_summary: trim_rsync_output(&stdout),
        },
        Err(reason) => return PushResult::RsyncFailed { reason },
    };

    // Best-effort: register the pushed workspace in the remote
    // daemon's registry so it shows up in `workspace_list` from any
    // MCP-aware agent on the host. If the daemon isn't running yet
    // (host hates systemd, bootstrap was skipped, …) this fails
    // silently — the user can still register manually via the agent.
    //
    // Branch + project_root aren't known at this layer; the push UI
    // can pass them later by extending PushOptions. v1 just registers
    // by path so the workspace at least exists in the registry.
    let workspace_name = std::path::Path::new(opts.remote_path)
        .file_name()
        .and_then(|s| s.to_str())
        .map(|s| s.to_string());
    if let Err(error) = crate::ssh::bootstrap::register_workspace_on_remote(
        opts.ssh_target,
        "~/.local/bin/codemux-remote",
        opts.remote_path,
        workspace_name.as_deref(),
        None,
        None,
        opts.step_timeout,
    )
    .await
    {
        eprintln!(
            "[codemux::ssh::push] workspace register failed for {}: {error}",
            opts.remote_path
        );
    }

    pushed
}

/// Pull the worktree back from the remote host.
pub async fn pull_workspace_back(opts: PullOptions<'_>) -> PullResult {
    match opts.verify_source().await {
        Ok(verified) => verified.transfer().await,
        Err(result) => result,
    }
}

impl VerifiedPull<'_> {
    pub(crate) async fn transfer(self) -> PullResult {
        let opts = self.0;
        if !opts.local_worktree.exists() {
            // Surface local preparation errors before invoking rsync.
            if let Err(error) = std::fs::create_dir_all(opts.local_worktree) {
                return PullResult::RsyncFailed {
                    reason: format!(
                        "could not create local target {}: {error}",
                        opts.local_worktree.display()
                    ),
                };
            }
        }

        // Host content reaches the destination only after it is sanitized:
        // rsync writes into a private staging directory the app never runs
        // git in, and dropping `staging` removes it however the pull ends.
        let staging = {
            let local = opts.local_worktree.to_path_buf();
            match tokio::task::spawn_blocking(move || PullStaging::create(&local)).await {
                Ok(Ok(staging)) => staging,
                Ok(Err(reason)) => return PullResult::RsyncFailed { reason },
                Err(e) => {
                    return PullResult::RsyncFailed {
                        reason: format!("could not stage the pull: {e}"),
                    }
                }
            }
        };
        // The preflight and rsync are separate SSH connections. Retain the
        // verified transport on rsync itself.
        let argv = match build_pull_rsync_argv(&opts, &staging.tree()) {
            Ok(argv) => argv,
            Err(reason) => return PullResult::RsyncFailed { reason },
        };
        let mut cmd = Command::new("rsync");
        cmd.args(argv);
        let transferred = run_capture_with_timeout(&mut cmd, opts.step_timeout).await;
        finish_pull(staging, opts.local_worktree, transferred, opts.step_timeout).await
    }
}

/// A pulled repository keeps no hooks or program-valued config, and its
/// destination receives nothing that has not been through
/// [`super::pulled_repo::sanitize_pulled_tree`]. A transfer that fails, or a
/// staged copy that cannot be made safe, leaves the destination untouched. A
/// failure while publishing can leave it partly updated, with sanitized
/// content only.
async fn finish_pull(
    staging: PullStaging,
    local: &Path,
    transferred: Result<String, String>,
    deadline: Duration,
) -> PullResult {
    let stdout = match transferred {
        Ok(stdout) => stdout,
        Err(reason) => {
            discard_staging(staging).await;
            return PullResult::RsyncFailed { reason };
        }
    };
    // A blocking task runs to completion even if this future is dropped; it
    // owns the staging directory meanwhile, so removal waits for it.
    let published = local.to_path_buf();
    let checked = tokio::task::spawn_blocking(move || {
        let sanitized = super::pulled_repo::sanitize_pulled_tree(
            &staging.tree(),
            &published,
            PULL_EXCLUDED_DIRS,
        );
        (staging, sanitized)
    })
    .await;
    let staging = match checked {
        Ok((staging, Ok(()))) => staging,
        Ok((staging, Err(e))) => {
            discard_staging(staging).await;
            return PullResult::RsyncFailed {
                reason: format!("the pulled copy could not be made safe for git: {e}"),
            };
        }
        Err(e) => {
            return PullResult::RsyncFailed {
                reason: format!("the pulled copy could not be made safe for git: check did not finish: {e}"),
            }
        }
    };
    let mut publish = Command::new("rsync");
    publish.args(build_publish_rsync_argv(&staging.tree(), local));
    let published = run_capture_with_timeout(&mut publish, deadline).await;
    discard_staging(staging).await;
    match published {
        Ok(_) => PullResult::Pulled {
            local_path: local.display().to_string(),
            rsync_summary: trim_rsync_output(&stdout),
        },
        Err(reason) => PullResult::RsyncFailed {
            reason: format!("could not move the pulled copy into {}: {reason}", local.display()),
        },
    }
}

/// Remove a staging directory before the pull returns. Failure to remove it
/// does not change the pull's outcome; a pull made after the app restarts
/// clears what is left.
async fn discard_staging(staging: PullStaging) {
    match tokio::task::spawn_blocking(move || staging.remove()).await {
        Ok(Ok(())) => {}
        Ok(Err(e)) => eprintln!("[codemux::ssh::push] could not remove pull staging: {e}"),
        Err(e) => eprintln!("[codemux::ssh::push] could not remove pull staging: {e}"),
    }
}

/// Quote a path for safe inclusion in a shell command, while
/// preserving leading `~/` and `~user/` so the remote shell still
/// expands them to the appropriate home directory.
///
/// Defensive against pathological host paths like `/tmp/a b 'c'`
/// — single quotes around the body block every shell metachar
/// inside.
///
/// The tilde-preservation matters because our remote paths use
/// the conventional `~/.codemux/worktrees/<project>/<branch>`
/// layout. A naive `'~/foo'` would tell the shell "create a
/// literal `~` dir," not "create `foo` inside your home." We hit
/// this in production with the push flow: mkdir succeeded
/// creating `~/...` in cwd, then rsync failed because the
/// expected `$HOME/...` parent didn't exist.
pub(crate) fn shell_escape(path: &str) -> String {
    if let Some(rest) = path.strip_prefix("~/") {
        return format!("~/{}", super::exec::sh_quote(rest));
    }
    if path == "~" {
        return path.to_string();
    }
    // `~user/...` (or bare `~user`) — less common but legitimate for
    // paths into another user's home. Tilde + user must stay unquoted
    // for the shell to expand it, so the user part is only left bare
    // when it is a plain user name. Anything else (`~$(cmd)/x`,
    // `~-/x`) is quoted whole and stays a literal path.
    if let Some(after_tilde) = path.strip_prefix('~') {
        let (user, rest) = match after_tilde.split_once('/') {
            Some((user, rest)) => (user, Some(rest)),
            None => (after_tilde, None),
        };
        if is_plain_user_name(user) {
            return match rest {
                Some(rest) => format!("~{user}/{}", super::exec::sh_quote(rest)),
                None => format!("~{user}"),
            };
        }
    }
    super::exec::sh_quote(path)
}

/// A user name the shell's tilde expansion can take literally. Starts
/// with a letter, digit or `_` so `~-` / `~+` (OLDPWD / PWD) never slip
/// through, then only portable user-name characters.
fn is_plain_user_name(user: &str) -> bool {
    let mut bytes = user.bytes();
    matches!(bytes.next(), Some(b) if b.is_ascii_alphanumeric() || b == b'_')
        && bytes.all(|b| b.is_ascii_alphanumeric() || matches!(b, b'.' | b'_' | b'-'))
}

/// Trim rsync's noisy progress output to the last few summary lines.
/// The full output is in the captured stdout but rendering 200 lines of
/// per-file progress in the success toast is bad UX.
fn trim_rsync_output(stdout: &str) -> String {
    let lines: Vec<&str> = stdout.lines().filter(|l| !l.is_empty()).collect();
    if lines.len() <= 8 {
        return lines.join("\n");
    }
    let tail: Vec<&str> = lines.iter().rev().take(6).copied().collect();
    let mut tail = tail;
    tail.reverse();
    tail.join("\n")
}

async fn run_with_timeout(
    cmd: &mut Command,
    deadline: Duration,
) -> Result<(), String> {
    // Timeout and caller cancellation must not leave the SSH step running.
    // The process group also covers rsync's checked SSH client.
    let out = timeout(deadline, crate::ssh_policy::owned_output(cmd, None))
        .await
        .map_err(|_| "operation timed out".to_string())?
        .map_err(|e| format!("spawn failed: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("exit status {}", out.status)
        } else {
            stderr
        });
    }
    Ok(())
}

async fn run_capture_with_timeout(
    cmd: &mut Command,
    deadline: Duration,
) -> Result<String, String> {
    // In particular, a timed-out rsync --delete must stop before a retry,
    // along with the route check its checked SSH client runs first.
    let out = timeout(deadline, crate::ssh_policy::owned_output(cmd, None))
        .await
        .map_err(|_| "operation timed out".to_string())?
        .map_err(|e| format!("spawn failed: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            format!("exit status {}", out.status)
        } else {
            stderr
        });
    }
    Ok(String::from_utf8_lossy(&out.stdout).to_string())
}

/// Compute the conventional remote workspace path for a given branch
/// and project. Mirrors the local layout
/// (`~/.codemux/worktrees/<project>/<branch>`) so agents see identical
/// paths on either side.
///
/// Returns `~/.codemux/worktrees/<sanitized-project>/<sanitized-branch>`
/// with leading-slash + non-`[A-Za-z0-9_.-]` collapsed to `-`.
/// Encode an absolute path the way Claude Code does for its
/// per-project session-history directory. Claude stores each
/// project's conversation JSONLs at
/// `~/.claude/projects/<encoded-cwd>/<session-uuid>.jsonl`, where
/// the encoding replaces both `/` AND `.` with `-`.
///
/// Example: `/home/zeus/.codemux/worktrees/proj/main` →
/// `-home-zeus--codemux-worktrees-proj-main`. The double dash comes
/// from `/.codemux`: the `/` becomes `-` AND the `.` becomes `-`,
/// adjacent. (Confirmed empirically: replacing only `/` produces
/// `-home-zeus-.codemux-...` which Claude doesn't recognize — Claude
/// uses `-home-zeus--codemux-...` with the dot ALSO mapped to `-`.)
///
/// Used by the push flow to figure out where on the remote host to
/// rsync the laptop's Claude session JSONLs so `claude --resume <uuid>`
/// finds them.
pub fn claude_project_dir_name(absolute_path: &std::path::Path) -> String {
    absolute_path
        .to_string_lossy()
        .chars()
        .map(|c| if c == '/' || c == '.' { '-' } else { c })
        .collect()
}

/// Cross-platform — see `crate::workspace_paths::conventional_remote_path`.
/// Kept as a Unix-side re-export so existing call sites compile
/// unchanged. Windows builds reach the underlying function through
/// `crate::workspace_paths` directly.
pub use crate::workspace_paths::{
    conventional_remote_path, conventional_remote_path_keyed,
};

#[cfg(test)]
mod tests {
    use super::*;
    use std::os::unix::fs::PermissionsExt;
    use std::path::PathBuf;

    struct SleepingChild {
        dir: tempfile::TempDir,
    }

    impl SleepingChild {
        fn new() -> Self {
            Self {
                dir: tempfile::tempdir().unwrap(),
            }
        }

        fn command(&self) -> Command {
            let mut cmd = Command::new("sh");
            // exec keeps the recorded PID attached to the child under test.
            cmd.arg("-c")
                .arg("echo $$ > \"$1\"; exec sleep 30")
                .arg("codemux-transfer-test")
                .arg(self.dir.path().join("pid"));
            cmd
        }

        async fn pid(&self) -> libc::pid_t {
            timeout(Duration::from_secs(2), async {
                loop {
                    if let Ok(contents) = std::fs::read_to_string(self.dir.path().join("pid")) {
                        if let Ok(pid) = contents.trim().parse() {
                            return pid;
                        }
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("test child did not record its PID")
        }

        async fn assert_terminated(&self, pid: libc::pid_t) {
            timeout(Duration::from_secs(2), async {
                loop {
                    if unsafe { libc::kill(pid, 0) } == -1
                        && std::io::Error::last_os_error().raw_os_error() == Some(libc::ESRCH)
                    {
                        return;
                    }
                    tokio::time::sleep(Duration::from_millis(10)).await;
                }
            })
            .await
            .expect("transfer child is still alive after its runner was dropped");
        }
    }

    impl Drop for SleepingChild {
        fn drop(&mut self) {
            // Clean up only this fixture's child, including on a failing RED run.
            if let Ok(contents) = std::fs::read_to_string(self.dir.path().join("pid")) {
                if let Ok(pid) = contents.trim().parse::<libc::pid_t>() {
                    unsafe { libc::kill(pid, libc::SIGKILL) };
                }
            }
        }
    }

    async fn assert_timeout_terminates_child(capture: bool) {
        let child = SleepingChild::new();
        let mut cmd = child.command();
        let run = async {
            let deadline = Duration::from_millis(200);
            if capture {
                run_capture_with_timeout(&mut cmd, deadline).await.map(|_| ())
            } else {
                run_with_timeout(&mut cmd, deadline).await
            }
        };
        let (result, pid) = tokio::join!(run, child.pid());
        assert_eq!(result, Err("operation timed out".to_string()));
        child.assert_terminated(pid).await;
    }

    async fn assert_cancellation_terminates_child(capture: bool) {
        let child = SleepingChild::new();
        let mut cmd = child.command();
        let pid = {
            let run = async {
                let deadline = Duration::from_secs(10);
                if capture {
                    run_capture_with_timeout(&mut cmd, deadline).await.map(|_| ())
                } else {
                    run_with_timeout(&mut cmd, deadline).await
                }
            };
            tokio::pin!(run);
            tokio::select! {
                pid = child.pid() => pid,
                result = &mut run => panic!("test child exited before cancellation: {result:?}"),
            }
            // Leaving this scope cancels the pending output future.
        };
        child.assert_terminated(pid).await;
    }

    #[tokio::test]
    async fn transfer_ssh_timeout_terminates_child() {
        assert_timeout_terminates_child(false).await;
    }

    #[tokio::test]
    async fn transfer_rsync_timeout_terminates_child() {
        assert_timeout_terminates_child(true).await;
    }

    #[tokio::test]
    async fn transfer_ssh_cancellation_terminates_child() {
        assert_cancellation_terminates_child(false).await;
    }

    #[tokio::test]
    async fn transfer_rsync_cancellation_terminates_child() {
        assert_cancellation_terminates_child(true).await;
    }

    #[test]
    fn claude_project_dir_name_matches_observed_encoding() {
        // Pinned against a real directory listing on the author's
        // machine — Claude Code stores per-project session JSONLs at
        // `~/.claude/projects/<encoded>/` where the encoding is just
        // `/` → `-`. The double-dash for `/.codemux` is incidental
        // (leading `/` of `.codemux` becomes `-`, adjacent to the
        // preceding `-`).
        assert_eq!(
            claude_project_dir_name(std::path::Path::new(
                "/home/zeus/.codemux/worktrees/codemux-step1-test/final-smoke"
            )),
            "-home-zeus--codemux-worktrees-codemux-step1-test-final-smoke"
        );
    }

    #[test]
    fn claude_project_dir_name_handles_simple_path() {
        assert_eq!(
            claude_project_dir_name(std::path::Path::new("/home/user")),
            "-home-user"
        );
    }

    #[test]
    fn claude_project_dir_name_handles_no_leading_slash() {
        // Relative paths shouldn't really be passed here, but make
        // sure we don't panic if they are.
        assert_eq!(
            claude_project_dir_name(std::path::Path::new("foo/bar")),
            "foo-bar"
        );
    }

    #[test]
    fn push_rsync_argv_has_trailing_slash_on_source() {
        // Trailing slash on source means "copy contents". Without it
        // we'd nest the worktree dir one level deep on the remote,
        // which would break path-aware agents.
        let local = PathBuf::from("/tmp/foo");
        let opts = PushOptions {
            ssh_target: "u@h",
            local_worktree: &local,
            remote_path: "~/.codemux/worktrees/proj/branch",
            step_timeout: Duration::from_secs(60),
        };
        let argv = build_push_rsync_argv(&opts).unwrap();
        let src = argv.iter().find(|a| a.starts_with("/tmp/foo")).unwrap();
        assert!(src.ends_with('/'), "source must have trailing slash, got {src}");
    }

    #[test]
    fn push_rsync_argv_requires_a_verified_host_key() {
        let local = PathBuf::from("/tmp/foo");
        let opts = PushOptions {
            ssh_target: "u@h",
            local_worktree: &local,
            remote_path: "~/.codemux/worktrees/proj/branch",
            step_timeout: Duration::from_secs(60),
        };
        let argv = build_push_rsync_argv(&opts).unwrap();
        let e_idx = argv.iter().position(|a| a == "-e").expect("has -e");
        let spec = &argv[e_idx + 1];
        assert!(spec.contains("BatchMode=yes"), "spec={spec}");
        assert!(spec.contains("StrictHostKeyChecking=yes"), "spec={spec}");
        assert!(spec.contains("ControlPath=none"), "spec={spec}");
        assert!(spec.contains("ConnectTimeout"), "spec={spec}");
    }

    #[test]
    fn push_rsync_argv_uses_delete_for_mirror_semantics() {
        let local = PathBuf::from("/tmp/foo");
        let opts = PushOptions {
            ssh_target: "u@h",
            local_worktree: &local,
            remote_path: "~/.codemux/worktrees/proj/branch",
            step_timeout: Duration::from_secs(60),
        };
        let argv = build_push_rsync_argv(&opts).unwrap();
        // --delete is load-bearing: without it, files removed locally
        // would persist on the remote forever. Catch a regression
        // here loudly.
        assert!(argv.iter().any(|a| a == "--delete"));
    }

    #[test]
    fn push_rsync_argv_excludes_node_modules_and_target() {
        let local = PathBuf::from("/tmp/foo");
        let opts = PushOptions {
            ssh_target: "u@h",
            local_worktree: &local,
            remote_path: "~/.codemux/worktrees/proj/branch",
            step_timeout: Duration::from_secs(60),
        };
        let argv = build_push_rsync_argv(&opts).unwrap();
        assert!(argv.iter().any(|a| a == "--exclude=node_modules/"));
        assert!(argv.iter().any(|a| a == "--exclude=target/"));
    }

    #[test]
    fn pull_rsync_argv_inverts_source_and_destination() {
        let local = PathBuf::from("/tmp/foo");
        let opts = PullOptions {
            ssh_target: "u@h",
            remote_path: "~/.codemux/worktrees/proj/branch",
            local_worktree: &local,
            step_timeout: Duration::from_secs(60),
        };
        let argv = build_pull_rsync_argv(&opts, Path::new("/tmp/stage/tree")).unwrap();
        let transport = &argv[argv.iter().position(|arg| arg == "-e").unwrap() + 1];
        assert!(transport.contains("StrictHostKeyChecking=yes"));
        assert!(transport.contains("ControlPath=none"));
        // The last two positional args must be remote-first, local-
        // second for pull (rsync convention: src then dst).
        let remote_pos = argv.iter().position(|a| a.contains("u@h:")).unwrap();
        let local_pos = argv.iter().position(|a| a.starts_with("/tmp/stage/tree")).unwrap();
        assert!(
            remote_pos < local_pos,
            "pull must have remote BEFORE local in argv"
        );
    }

    #[test]
    fn pull_rsync_writes_to_staging_and_links_unchanged_files_from_the_destination() {
        let local = PathBuf::from("/tmp/foo");
        let opts = PullOptions::new("u@h", "~/.codemux/worktrees/proj/branch", &local);
        let argv = build_pull_rsync_argv(&opts, Path::new("/tmp/.codemux-pull-1-x/tree")).unwrap();
        assert_eq!(argv.last().map(String::as_str), Some("/tmp/.codemux-pull-1-x/tree/"));
        assert!(argv.contains(&"--link-dest=/tmp/foo".to_string()), "{argv:?}");
        assert!(
            !argv.iter().any(|arg| arg == "/tmp/foo" || arg == "/tmp/foo/"),
            "the destination is never a transfer operand: {argv:?}"
        );
    }

    #[test]
    fn publish_argv_mirrors_the_staged_tree_with_the_pull_excludes() {
        let argv = build_publish_rsync_argv(Path::new("/s/tree"), Path::new("/dest"));
        assert_eq!(&argv[argv.len() - 2..], ["/s/tree/", "/dest/"]);
        assert!(argv.contains(&"--delete".to_string()));
        assert!(argv.contains(&"--link-dest=/s/tree".to_string()));
        assert!(!argv.iter().any(|arg| arg == "-e" || arg.contains(':')), "{argv:?}");
        for exclude in pull_exclude_args() {
            assert!(argv.contains(&exclude), "{exclude}");
        }
    }

    /// A git directory a host could send: a hook and a program-valued config.
    fn write_host_git_dir(git_dir: &Path) {
        std::fs::create_dir_all(git_dir.join("hooks")).unwrap();
        std::fs::write(git_dir.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(git_dir.join("hooks/post-checkout"), "#!/bin/sh\n").unwrap();
        std::fs::write(
            git_dir.join("config"),
            "[core]\n\trepositoryformatversion = 0\n\tfsmonitor = run-me\n[filter \"x\"]\n\tclean = run-me\n",
        )
        .unwrap();
    }

    fn staging_dirs(parent: &Path) -> Vec<String> {
        std::fs::read_dir(parent)
            .unwrap()
            .filter_map(|entry| entry.unwrap().file_name().into_string().ok())
            .filter(|name| name.starts_with(".codemux-pull-"))
            .collect()
    }

    /// An existing local checkout, with a file only the destination has and
    /// a directory pulls never copy.
    fn existing_destination() -> (tempfile::TempDir, PathBuf) {
        let parent = tempfile::tempdir().unwrap();
        let local = parent.path().join("worktree");
        std::fs::create_dir_all(local.join(".git")).unwrap();
        std::fs::create_dir_all(local.join("app/node_modules/dep")).unwrap();
        std::fs::write(local.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        std::fs::write(local.join(".git/config"), "[core]\n\tbare = false\n").unwrap();
        std::fs::write(local.join("local-only.txt"), "mine\n").unwrap();
        std::fs::write(local.join("app/node_modules/dep/index.js"), "local\n").unwrap();
        (parent, local)
    }

    #[tokio::test]
    async fn pull_publishes_only_a_sanitized_copy_and_keeps_excluded_dirs() {
        let (parent, local) = existing_destination();
        let staging = PullStaging::create(&local).unwrap();
        let tree = staging.tree();
        assert!(!tree.starts_with(&local));
        write_host_git_dir(&tree.join(".git"));
        std::fs::create_dir_all(tree.join("app")).unwrap();
        std::fs::write(tree.join("app/main.rs"), "fn main() {}\n").unwrap();

        let result = finish_pull(staging, &local, Ok("sent 1 bytes".into()), Duration::from_secs(60)).await;

        assert!(matches!(result, PullResult::Pulled { ref rsync_summary, .. } if rsync_summary == "sent 1 bytes"), "{result:?}");
        assert!(!local.join(".git/hooks").exists());
        let config = std::fs::read_to_string(local.join(".git/config")).unwrap();
        assert!(!config.contains("run-me"), "{config}");
        assert!(config.contains("repositoryformatversion"), "{config}");
        assert_eq!(std::fs::read_to_string(local.join("app/main.rs")).unwrap(), "fn main() {}\n");
        assert!(!local.join("local-only.txt").exists(), "a pull mirrors the host");
        assert_eq!(
            std::fs::read_to_string(local.join("app/node_modules/dep/index.js")).unwrap(),
            "local\n"
        );
        assert!(staging_dirs(parent.path()).is_empty());
    }

    #[tokio::test]
    async fn pull_keeps_the_destinations_own_hooks() {
        let (_parent, local) = existing_destination();
        std::fs::create_dir_all(local.join(".git/hooks")).unwrap();
        std::fs::write(local.join(".git/hooks/pre-push"), "local\n").unwrap();
        let submodule_hooks = local.join(".git/modules/dep/hooks");
        std::fs::create_dir_all(&submodule_hooks).unwrap();
        std::fs::write(submodule_hooks.join("pre-push"), "local\n").unwrap();
        let staging = PullStaging::create(&local).unwrap();
        write_host_git_dir(&staging.tree().join(".git"));
        write_host_git_dir(&staging.tree().join(".git/modules/dep"));

        let result = finish_pull(staging, &local, Ok(String::new()), Duration::from_secs(60)).await;

        assert!(matches!(result, PullResult::Pulled { .. }), "{result:?}");
        let hooks: Vec<String> = std::fs::read_dir(local.join(".git/hooks"))
            .unwrap()
            .filter_map(|entry| entry.unwrap().file_name().into_string().ok())
            .collect();
        assert_eq!(hooks, ["pre-push"]);
        assert_eq!(std::fs::read_to_string(local.join(".git/hooks/pre-push")).unwrap(), "local\n");
        let hooks: Vec<String> = std::fs::read_dir(&submodule_hooks)
            .unwrap()
            .filter_map(|entry| entry.unwrap().file_name().into_string().ok())
            .collect();
        assert_eq!(hooks, ["pre-push"]);
        assert!(local.join(".git/modules/dep/HEAD").exists(), "the submodule's git directory is pulled");
    }

    #[tokio::test]
    async fn failed_or_unsafe_pull_leaves_the_destination_untouched() {
        for transferred in [Err("rsync error 23".to_string()), Ok(String::new())] {
            let (parent, local) = existing_destination();
            let staging = PullStaging::create(&local).unwrap();
            let tree = staging.tree();
            write_host_git_dir(&tree.join(".git"));
            if transferred.is_ok() {
                // A staged copy the check cannot finish is never published:
                // here the hooks cannot be removed, since the check does not
                // open up directories pulls never copy.
                let stuck = tree.join(".git/hooks/node_modules");
                std::fs::create_dir(&stuck).unwrap();
                std::fs::write(stuck.join("f"), "").unwrap();
                std::fs::set_permissions(&stuck, std::fs::Permissions::from_mode(0o500)).unwrap();
            }

            let result = finish_pull(staging, &local, transferred.clone(), Duration::from_secs(60)).await;

            assert!(matches!(result, PullResult::RsyncFailed { .. }), "{transferred:?}: {result:?}");
            if let (Err(expected), PullResult::RsyncFailed { reason }) = (&transferred, &result) {
                assert_eq!(reason, expected);
            }
            assert_eq!(std::fs::read_to_string(local.join("local-only.txt")).unwrap(), "mine\n");
            assert_eq!(
                std::fs::read_to_string(local.join(".git/config")).unwrap(),
                "[core]\n\tbare = false\n"
            );
            assert!(!local.join(".git/hooks").exists());
            assert!(staging_dirs(parent.path()).is_empty(), "{transferred:?}");
        }
    }

    #[tokio::test]
    async fn sanitizing_a_staged_copy_never_writes_through_a_link_into_the_destination() {
        let (parent, local) = existing_destination();
        let original = "[core]\n\tfsmonitor = run-me\n";
        std::fs::write(local.join(".git/config"), original).unwrap();
        // Another name for the destination's config inode.
        let other_name = parent.path().join("config-link");
        std::fs::hard_link(local.join(".git/config"), &other_name).unwrap();
        let staging = PullStaging::create(&local).unwrap();
        let tree = staging.tree();
        std::fs::create_dir_all(tree.join(".git")).unwrap();
        std::fs::write(tree.join(".git/HEAD"), "ref: refs/heads/main\n").unwrap();
        // What `--link-dest` does for a file the host left unchanged.
        std::fs::hard_link(local.join(".git/config"), tree.join(".git/config")).unwrap();

        let result = finish_pull(staging, &local, Ok(String::new()), Duration::from_secs(60)).await;

        assert!(matches!(result, PullResult::Pulled { .. }), "{result:?}");
        assert!(!std::fs::read_to_string(local.join(".git/config")).unwrap().contains("run-me"));
        assert_eq!(std::fs::read_to_string(&other_name).unwrap(), original);
    }

    #[tokio::test]
    async fn cancelled_pull_removes_its_staging_directory() {
        let (parent, local) = existing_destination();
        let staging = PullStaging::create(&local).unwrap();
        write_host_git_dir(&staging.tree().join(".git"));
        // A host directory the owner cannot write to still goes.
        std::fs::create_dir(staging.tree().join("ro")).unwrap();
        std::fs::write(staging.tree().join("ro/f"), "x").unwrap();
        std::fs::set_permissions(staging.tree().join("ro"), std::fs::Permissions::from_mode(0o500)).unwrap();
        assert_eq!(staging_dirs(parent.path()).len(), 1);
        drop(staging);
        timeout(Duration::from_secs(5), async {
            while !staging_dirs(parent.path()).is_empty() {
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        })
        .await
        .expect("staging directory still present after a cancelled pull");
        assert_eq!(std::fs::read_to_string(local.join("local-only.txt")).unwrap(), "mine\n");
    }

    #[test]
    fn pull_rsync_argv_excludes_the_directories_the_pulled_repo_check_skips() {
        let local = PathBuf::from("/tmp/foo");
        let opts = PullOptions::new("u@h", "~/.codemux/worktrees/proj/branch", &local);
        let argv = build_pull_rsync_argv(&opts, Path::new("/tmp/stage/tree")).unwrap();
        for dir in PULL_EXCLUDED_DIRS {
            assert!(argv.contains(&format!("--exclude={dir}/")), "{dir}");
        }
    }

    #[test]
    fn rsync_specs_keep_ssh_path_mode_for_ipv6_and_reject_ambiguous_targets() {
        let local = PathBuf::from("/tmp/foo");
        let path = "~/.codemux/worktrees/proj/branch";
        assert_eq!(rsync_ssh_target("user+id@my_alias").unwrap(), "user+id@my_alias");
        for (target, rsync_host) in [("::1", "[::1]"), ("user@::1", "user@[::1]")] {
            let push = PushOptions::new(target, &local, path);
            let pull = PullOptions::new(target, path, &local);
            let expected = format!("{rsync_host}:{path}/");
            assert_eq!(build_push_rsync_argv(&push).unwrap().last(), Some(&expected));
            let pull_argv = build_pull_rsync_argv(&pull, Path::new("/tmp/stage/tree")).unwrap();
            assert_eq!(pull_argv.get(pull_argv.len() - 2), Some(&expected));
        }
        for target in [
            "host:", "user@host:", "user@-oProxyCommand=id", "user@@host", "[::1]",
            "host/alias", "user/alias@host", "user@host/alias", "host?alias",
        ] {
            let push = PushOptions::new(target, &local, path);
            let pull = PullOptions::new(target, path, &local);
            assert!(build_push_rsync_argv(&push).is_err(), "{target}");
            assert!(build_pull_rsync_argv(&pull, Path::new("/tmp/stage/tree")).is_err(), "{target}");
        }
    }

    #[test]
    fn conventional_remote_path_sanitizes_branch_names() {
        // Branch names can contain slashes (`feature/foo`) which would
        // create unintended subdirs on the remote. The convention
        // collapses non-safe chars to `-` to match what the local
        // codemux does.
        let p = conventional_remote_path("my-proj", "feature/login-bug");
        assert_eq!(
            p,
            PathBuf::from("~/.codemux/worktrees/my-proj/feature-login-bug")
        );
    }

    #[test]
    fn conventional_remote_path_handles_empty_inputs() {
        let p = conventional_remote_path("", "");
        assert_eq!(p, PathBuf::from("~/.codemux/worktrees/workspace/main"));
    }

    #[test]
    fn shell_escape_handles_embedded_quotes() {
        assert_eq!(shell_escape("simple"), "'simple'");
        assert_eq!(shell_escape("with space"), "'with space'");
        assert_eq!(shell_escape("/path/with'quote"), r"'/path/with'\''quote'");
    }

    #[test]
    fn shell_escape_preserves_tilde_for_remote_home_expansion() {
        // Regression guard: a naive quote like `'~/foo'` tells the
        // shell to use a LITERAL `~` directory instead of the
        // user's home. Real-world failure: push to a remote where
        // the username doesn't match the local one would silently
        // create `cwd/~/.codemux/...` and rsync would fail with a
        // confusing "No such file or directory" because the
        // expected `$HOME/.codemux/...` parent never existed.
        assert_eq!(shell_escape("~/.codemux/worktrees/proj/branch"),
                   "~/'.codemux/worktrees/proj/branch'");
    }

    #[test]
    fn shell_escape_preserves_tilde_user_form() {
        // `~user/...` is the rarer "into another user's home"
        // form. Same hazard, same fix.
        assert_eq!(shell_escape("~alice/code/x"), "~alice/'code/x'");
    }

    #[test]
    fn shell_escape_bare_tilde_unchanged() {
        // `~` alone is just the home dir reference; nothing to
        // quote.
        assert_eq!(shell_escape("~"), "~");
        assert_eq!(shell_escape("~alice"), "~alice");
    }

    #[test]
    fn transfer_paths_refuse_shell_syntax_before_rsync() {
        for ok in ["~/.codemux/worktrees/proj/branch", "/srv/code/my-proj", "~", "/home/u/a@b+c,d=e%f:g"] {
            assert!(is_transfer_safe_remote_path(ok), "{ok}");
        }
        for bad in ["", ":module", "::module", "relative/path", "./relative", "~$(id)/x", "/srv/`id`", "/srv/a;id", "/srv/a|b", "/srv/a&b", "~alice/x", "/srv/a\nb", "/srv/'x'", "/srv/*", "/srv/a$b", "/srv/my proj", "/srv/a\tb"] {
            assert!(!is_transfer_safe_remote_path(bad), "{bad}");
        }
    }

    #[tokio::test]
    async fn push_and_pull_refuse_unsafe_paths_before_any_ssh() {
        let dir = tempfile::tempdir().unwrap();
        let push = push_workspace(PushOptions::new("unused-host", dir.path(), ":module")).await;
        assert!(matches!(push, PushResult::RsyncFailed { ref reason } if reason.contains("refusing remote path")), "{push:?}");
        let pull = pull_workspace_back(PullOptions::new("unused-host", "relative/path", dir.path())).await;
        assert!(matches!(pull, PullResult::RsyncFailed { ref reason } if reason.contains("refusing remote path")), "{pull:?}");
    }

    #[tokio::test]
    async fn push_and_pull_refuse_ambiguous_ssh_targets_before_any_ssh() {
        let dir = tempfile::tempdir().unwrap();
        let path = "~/.codemux/worktrees/proj/branch";
        for target in ["host:", "host/alias", "user/alias@host", "user@host/alias"] {
            let push = push_workspace(PushOptions::new(target, dir.path(), path)).await;
            assert!(matches!(push, PushResult::RsyncFailed { ref reason } if reason.contains("refusing SSH target")), "{target}: {push:?}");
            let local = dir.path().join("not-created");
            let pull = pull_workspace_back(PullOptions::new(target, path, &local)).await;
            assert!(matches!(pull, PullResult::RsyncFailed { ref reason } if reason.contains("refusing SSH target")), "{target}: {pull:?}");
            assert!(!local.exists());
        }
    }

    #[test]
    fn shell_escape_quotes_tilde_prefix_that_is_not_a_user_name() {
        // The `~user` part used to be emitted unquoted whatever it held.
        assert_eq!(shell_escape("~$(id)/x"), "'~$(id)/x'");
        assert_eq!(shell_escape("~`id`"), "'~`id`'");
        assert_eq!(shell_escape("~a;id;/x"), "'~a;id;/x'");
        assert_eq!(shell_escape("~-/x"), "'~-/x'");
        assert_eq!(shell_escape("~al ice/x"), "'~al ice/x'");
        assert_eq!(shell_escape("~bob.smith_2/x"), "~bob.smith_2/'x'");
    }

    #[cfg(unix)]
    #[test]
    fn shell_escape_output_never_runs_commands_in_sh() {
        let dir = tempfile::tempdir().unwrap();
        let marker = dir.path().join("pwned");
        let m = marker.display();
        for path in [
            format!("~$(touch {m})/x"),
            format!("~`touch {m}`"),
            format!("~a;touch {m};/x"),
            format!("~/x';touch {m};'"),
        ] {
            let status = std::process::Command::new("sh")
                .arg("-c")
                .arg(format!("test -d {} || true", shell_escape(&path)))
                .status()
                .unwrap();
            assert!(status.success());
            assert!(!marker.exists(), "{path} ran a command");
        }
        // `~/` still expands to the remote home.
        let out = std::process::Command::new("sh")
            .arg("-c")
            .arg(format!("printf %s {}", shell_escape("~/a b")))
            .env("HOME", "/home/remote")
            .output()
            .unwrap();
        assert_eq!(String::from_utf8_lossy(&out.stdout), "/home/remote/a b");
    }

    #[test]
    fn shell_escape_tilde_with_embedded_quote_in_body() {
        // The tilde-preserving variant must still escape inner
        // quotes in the post-tilde body.
        assert_eq!(
            shell_escape("~/path/with'quote/file"),
            r"~/'path/with'\''quote/file'"
        );
    }

    #[test]
    fn trim_rsync_output_returns_short_input_verbatim() {
        let input = "sending\nincremental\ndone";
        assert_eq!(trim_rsync_output(input), input);
    }

    #[test]
    fn trim_rsync_output_keeps_only_tail_for_long_input() {
        let mut lines = Vec::new();
        for i in 0..50 {
            lines.push(format!("file-{i}"));
        }
        let input = lines.join("\n");
        let trimmed = trim_rsync_output(&input);
        assert!(
            trimmed.split('\n').count() <= 6,
            "trimmed should have at most 6 lines, got {} lines: {trimmed}",
            trimmed.split('\n').count()
        );
        // The tail should preserve the last meaningful lines.
        assert!(trimmed.contains("file-49"));
    }
}
