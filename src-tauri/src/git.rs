use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::time::Duration;

#[derive(Debug, Clone, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
pub enum FileStatus {
    Added,
    Modified,
    Deleted,
    Renamed,
    Untracked,
    Copied,
    Conflicted,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitFileStatus {
    pub path: String,
    pub status: FileStatus,
    pub is_staged: bool,
    pub is_unstaged: bool,
    #[serde(default)]
    pub additions: u32,
    #[serde(default)]
    pub deletions: u32,
    #[serde(default)]
    pub conflict_type: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BaseBranchDiff {
    pub files: Vec<GitFileStatus>,
    pub merge_base_commit: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct FileDiff {
    pub diff: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitDiffStat {
    pub staged_additions: u32,
    pub staged_deletions: u32,
    pub unstaged_additions: u32,
    pub unstaged_deletions: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitBranchInfo {
    pub branch: Option<String>,
    pub ahead: u32,
    pub behind: u32,
    pub has_upstream: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct CommitSummary {
    pub short_hash: String,
    pub subject: String,
    pub body: String,
}

/// Sanitize a branch name so it can be used as a filesystem directory
/// component on every supported OS.
///
/// Replaces the path-separator characters (`/` and `\`) plus all
/// Windows-forbidden filename characters (`< > : " | ? *`) with `-`.
/// Linux would accept most of these (only `/` is forbidden), but worktrees
/// created on a Linux machine may eventually be synced, checked out, or
/// listed by a Windows user (e.g. through `codemux workspace export`), so
/// we apply the Windows-strict rule cross-platform and accept that it's
/// slightly noisier than strictly necessary on Linux.
///
/// Not cfg-gated — same behavior on every platform. The test for this
/// function runs on every CI matrix leg and catches regressions in the
/// character set if someone edits it later.
///
/// Reference: https://learn.microsoft.com/en-us/windows/win32/fileio/naming-a-file
/// (see "Naming Conventions" — forbidden chars in NTFS/FAT filenames).
pub(crate) fn sanitize_branch_for_worktree_path(branch: &str) -> String {
    branch
        .chars()
        .map(|c| match c {
            '/' | '\\' | '<' | '>' | ':' | '"' | '|' | '?' | '*' => '-',
            _ => c,
        })
        .collect()
}

pub(crate) const GIT_PROCESS_KIND: &str = "git-hook";

/// Builds every git command Codemux runs, in the app, the CLI and
/// codemux-remote. A source-scan test keeps other `git` spawns out of
/// production code.
///
/// Git runs repository content: hooks (`.git/hooks`, `core.hooksPath`) and
/// commands named in `.git/config` such as `core.fsmonitor`, which any agent
/// working in the checkout can write. So git carries the agent-process marker,
/// and everything it starts inherits it: a `codemux` that a hook runs reaches
/// the control socket as an agent, refused admin commands, never as the owner.
/// Unlike setup scripts, git is not registered for ancestry (most callers wait
/// on `output()`, which gives no pid). The socket also checks this marker on a
/// live git/gh/glab ancestor, so a hook that clears its own environment stays
/// read-only while Git runs. A hook that outlives Git escapes that check; the
/// owner lock (`codemux owner passphrase set`) covers that case.
///
/// Git also runs with `GIT_OPTIONAL_LOCKS=0`. Codemux reads status and
/// diffs in the background while agents commit in the same checkout; an
/// opportunistic index refresh takes `.git/index.lock`, and the agent's
/// `git add` or `git commit` then fails because the lock exists. Commands
/// that change the repository still take every lock they need.
///
/// App-run git also ignores `core.fsmonitor`, so reading a checkout never
/// starts a program named in its config. The setting is appended to any
/// `GIT_CONFIG_COUNT` entries inherited from the app's environment.
/// Hooks are left alone: commits and pushes the user starts run their hooks.
/// So are filter drivers (`filter.<name>.clean` and `.process`): git still
/// runs the ones a checkout's config names when it reads changed files.
///
/// Those are the only changes to git's environment besides the AppImage
/// loader fixups of [`crate::execution::host_command`], so `GIT_*`, SSH
/// agents and credential helpers work as before. A caller that clears the
/// environment must set them again.
pub(crate) fn git_command() -> Command {
    let mut cmd = crate::execution::host_command("git");
    add_git_environment(&mut cmd);
    cmd
}

fn add_git_environment(cmd: &mut Command) {
    cmd.env(crate::control_identity::AGENT_PROCESS_ENV, GIT_PROCESS_KIND);
    cmd.env("GIT_OPTIONAL_LOCKS", "0");
    cmd.envs(fsmonitor_off_env(std::env::var_os("GIT_CONFIG_COUNT").as_deref()));
}

fn fsmonitor_off_env(inherited: Option<&std::ffi::OsStr>) -> Vec<(String, String)> {
    let index = match inherited.map(|count| count.to_str().map(str::trim_start)) {
        None | Some(Some("")) => 0,
        Some(Some(count)) => match count.parse::<usize>() {
            Ok(count) => count,
            Err(_) => return Vec::new(),
        },
        Some(None) => return Vec::new(),
    };
    vec![
        ("GIT_CONFIG_COUNT".to_string(), (index + 1).to_string()),
        (format!("GIT_CONFIG_KEY_{index}"), "core.fsmonitor".to_string()),
        (format!("GIT_CONFIG_VALUE_{index}"), "false".to_string()),
    ]
}

pub(crate) fn git_command_with_args(args: &[&str]) -> Command {
    let mut cmd = git_command();
    if args.starts_with(&["--literal-pathspecs"]) {
        cmd.env_remove("GIT_GLOB_PATHSPECS").env_remove("GIT_ICASE_PATHSPECS");
    }
    cmd.args(args);
    cmd
}

pub(crate) fn git_command_tokio() -> tokio::process::Command {
    git_command().into()
}

/// Builds every `gh` and `glab` command Codemux runs. Both start git
/// themselves (`gh pr create` reads the checkout with it, `gh pr merge
/// --delete-branch` switches and deletes local branches), so they carry
/// git's marker, and the repository hooks that git fires run as agents too.
/// The same source-scan test keeps other `gh` and `glab` spawns out of
/// production code. The git they start skips optional locks for the same
/// reason [`git_command`]'s does.
pub(crate) fn source_control_cli_command(program: &str) -> Command {
    let mut cmd = crate::execution::host_command(program);
    add_git_environment(&mut cmd);
    cmd
}

#[cfg(test)]
#[path = "git_command_tests.rs"]
mod command_tests;

const GIT_LOCAL_TIMEOUT: Duration = Duration::from_secs(5 * 60);
const GIT_LONG_TIMEOUT: Duration = Duration::from_secs(60 * 60);

const GIT_GLOBAL_OPTIONS_WITH_VALUE: &[&str] =
    &["-c", "-C", "--git-dir", "--work-tree", "--namespace", "--config-env"];

fn git_subcommand(cmd: &Command) -> (Option<String>, Option<String>) {
    let mut args = cmd.get_args().map(|arg| arg.to_string_lossy().into_owned());
    while let Some(arg) = args.next() {
        if GIT_GLOBAL_OPTIONS_WITH_VALUE.contains(&arg.as_str()) {
            args.next();
        } else if !arg.starts_with('-') {
            return (Some(arg), args.next());
        }
    }
    (None, None)
}

fn git_timeout(cmd: &Command) -> Duration {
    let long = match git_subcommand(cmd) {
        (Some(sub), next) => match sub.as_str() {
            "clone" | "fetch" | "pull" | "push" | "ls-remote" | "remote" | "submodule" | "commit"
            | "merge" | "rebase" | "cherry-pick" | "revert" | "am" | "checkout" | "switch"
            | "stash" | "gc" | "maintenance" => true,
            "worktree" => next.as_deref() == Some("add"),
            _ => false,
        },
        (None, _) => false,
    };
    if long { GIT_LONG_TIMEOUT } else { GIT_LOCAL_TIMEOUT }
}

fn git_output(cmd: Command) -> Result<std::process::Output, String> {
    let timeout = git_timeout(&cmd);
    git_output_within(cmd, timeout)
}

fn git_output_within(cmd: Command, timeout: Duration) -> Result<std::process::Output, String> {
    use crate::git_provider::exec::{output_timed, TimedFailure};
    let subcommand = git_subcommand(&cmd).0.unwrap_or_default();
    output_timed(cmd, timeout).map_err(|failure| match failure {
        TimedFailure::Spawn(e) | TimedFailure::Wait(e) => format!("Failed to run git: {e}"),
        TimedFailure::Timeout => format!(
            "git {subcommand} did not finish within {} and was stopped",
            describe_duration(timeout)
        ),
        TimedFailure::OutputTooLarge { stream, .. } => format!("git {subcommand} {stream} was too large"),
    })
}

fn describe_duration(duration: Duration) -> String {
    match duration.as_secs() {
        secs if secs >= 60 && secs % 60 == 0 => format!("{} minutes", secs / 60),
        0 => format!("{}ms", duration.as_millis()),
        secs => format!("{secs}s"),
    }
}

fn run_git(repo_path: &Path, args: &[&str]) -> Result<String, String> {
    let mut cmd = git_command_with_args(args);
    cmd.current_dir(repo_path);
    let output = git_output(cmd)?;

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "git {} failed: {}",
            args.strip_prefix(&["--literal-pathspecs"]).unwrap_or(args).first().unwrap_or(&""),
            stderr.trim()
        ));
    }

    Ok(String::from_utf8_lossy(&output.stdout).trim_end().to_string())
}

fn run_git_permissive(repo_path: &Path, args: &[&str]) -> String {
    let mut cmd = git_command();
    cmd.args(args).current_dir(repo_path);
    git_output(cmd)
        .ok()
        .filter(|o| o.status.success())
        .map(|o| String::from_utf8_lossy(&o.stdout).trim_end().to_string())
        .unwrap_or_default()
}

pub fn current_branch(repo_path: &Path) -> Option<String> {
    Some(run_git_permissive(repo_path, &["branch", "--show-current"])).filter(|b| !b.is_empty())
}

/// Clone a remote repository into `target_dir`. Used by cross-device
/// workspace adoption when a sibling-device workspace has no shared
/// host — we clone the git remote and create a fresh worktree at the
/// branch.
///
/// `target_dir` must NOT already exist (git clone refuses if the
/// target dir is non-empty). Caller is expected to compute a unique
/// target like `~/.codemux/projects/<basename>` and bail with a
/// structured error if it collides.
///
/// Returns the absolute path of the cloned repo on success.
///
/// SSH credentials and any git auth (token, key) live in the user's
/// `~/.gitconfig` / `~/.ssh` / `~/.netrc` — this helper inherits
/// them implicitly via the spawned git process. We never marshal
/// credentials through this layer.
pub fn git_clone(remote_url: &str, target_dir: &Path) -> Result<String, String> {
    if remote_url.trim().is_empty() {
        return Err("git_clone: remote_url cannot be empty".into());
    }
    if remote_url.trim_start().starts_with('-') {
        return Err("git_clone: remote_url cannot start with '-'".into());
    }
    if target_dir.exists() {
        return Err(format!(
            "git_clone: target directory already exists: {}",
            target_dir.display()
        ));
    }
    #[cfg(test)]
    {
        if remote_url.starts_with("test://") {
            return Ok(target_dir.to_string_lossy().to_string());
        }
    }
    let parent = target_dir.parent().ok_or_else(|| {
        format!(
            "git_clone: target path has no parent directory: {}",
            target_dir.display()
        )
    })?;
    std::fs::create_dir_all(parent).map_err(|e| {
        format!("git_clone: failed to create parent {}: {e}", parent.display())
    })?;
    let target_str = target_dir.to_string_lossy().to_string();
    let mut cmd = git_command();
    cmd.args(["clone", "--no-checkout", "--", remote_url, &target_str])
        .current_dir(parent);
    let output = match git_output(cmd) {
        Ok(output) => output,
        Err(e) => {
            let _ = std::fs::remove_dir_all(target_dir);
            return Err(format!("git_clone: {e}"));
        }
    };
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        let _ = std::fs::remove_dir_all(target_dir);
        return Err(format!(
            "git clone failed: {}",
            stderr.trim()
        ));
    }
    Ok(target_str)
}

#[cfg(test)]
mod git_clone_input_validation {
    use super::git_clone;
    use std::path::PathBuf;

    #[test]
    fn rejects_empty_or_option_shaped_remote_url() {
        let tmp = tempfile::tempdir().unwrap();
        for (url, expected) in [
            ("", "cannot be empty"),
            ("   \t  ", "cannot be empty"),
            ("--upload-pack=touch /tmp/x", "cannot start with '-'"),
        ] {
            let err = git_clone(url, &tmp.path().join("t")).unwrap_err();
            assert!(err.contains(expected), "{url:?}: {err}");
            assert!(!tmp.path().join("t").exists());
        }
    }

    #[test]
    fn target_dir_must_not_exist() {
        let tmp = tempfile::tempdir().unwrap();
        let err = git_clone("test://foo", tmp.path()).unwrap_err();
        assert!(err.contains("already exists"), "got: {err}");
        let fresh = tmp.path().join("fresh");
        assert_eq!(PathBuf::from(git_clone("test://foo/bar.git", &fresh).unwrap()), fresh);
    }
}

fn run_git_full(repo_path: &Path, args: &[&str]) -> Result<(String, String, bool), String> {
    let mut cmd = git_command();
    cmd.args(args).current_dir(repo_path);
    let output = git_output(cmd)?;
    let stdout = String::from_utf8_lossy(&output.stdout).trim_end().to_string();
    let stderr = String::from_utf8_lossy(&output.stderr).trim_end().to_string();
    Ok((stdout, stderr, output.status.success()))
}

/// Resolve a usable upstream ref for the current branch.
///
/// Returns the ref name (e.g. `origin/main`) we should diff against to
/// compute ahead/behind and "is this commit pushed?" — or `None` if the
/// branch genuinely hasn't been published yet.
///
/// Priority:
/// 1. Formal upstream tracking via `branch.<name>.{remote,merge}`. This is
///    what `@{upstream}` resolves to. Set automatically by clone and by
///    `git push -u`.
/// 2. Fallback: a same-named remote-tracking ref (`refs/remotes/<remote>/<branch>`).
///    This catches branches that were pushed without `-u` — for example
///    via `push.autoSetupRemote=true` or `git push origin <branch>`. Git
///    accepts those pushes but doesn't write the tracking config, so
///    `@{upstream}` stays unset even though the branch clearly exists on
///    the remote. Before this fallback, the UI mistakenly offered to
///    "Publish Branch" for such branches.
///
/// `origin` is preferred when multiple remotes match, since it's the
/// conventional default and what `git push` targets when no remote is
/// specified.
fn resolve_upstream_ref(repo_path: &Path) -> Option<String> {
    let upstream = run_git_permissive(
        repo_path,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
    );
    if !upstream.is_empty() {
        return Some(upstream);
    }

    let branch = run_git_permissive(repo_path, &["branch", "--show-current"]);
    if branch.is_empty() {
        return None;
    }

    let remotes_raw = run_git_permissive(repo_path, &["remote"]);
    let mut remotes: Vec<&str> = remotes_raw.lines().filter(|r| !r.is_empty()).collect();
    remotes.sort_by_key(|r| if *r == "origin" { 0 } else { 1 });

    for remote in remotes {
        let ref_name = format!("refs/remotes/{remote}/{branch}");
        let resolved = run_git_permissive(
            repo_path,
            &["rev-parse", "--verify", "--quiet", &ref_name],
        );
        if !resolved.is_empty() {
            return Some(format!("{remote}/{branch}"));
        }
    }
    None
}

/// `git diff --numstat -z` between the index and the working tree. Plumbing,
/// unlike porcelain `git diff`, never refreshes and rewrites the index, so a
/// background read can't hold `.git/index.lock` while an agent commits.
///
/// Diffs the app reads on its own pass `--no-ext-diff --no-textconv`, so
/// they never start a diff program named in repository config.
fn unstaged_numstat(repo_path: &Path) -> Result<String, String> {
    run_git(repo_path, &["diff-files", "--no-ext-diff", "--no-textconv", "--numstat", "-z"])
}

/// `git diff --cached --numstat -z` in plumbing form (see
/// [`unstaged_numstat`]). Porcelain diff detects renames by default, so
/// `-M` keeps the counts the same. On an unborn branch there is no HEAD
/// yet, and everything staged is new: compare against the empty tree, as
/// porcelain does.
fn staged_numstat(repo_path: &Path) -> Result<String, String> {
    const DIFF: [&str; 6] = ["diff-index", "--no-ext-diff", "--no-textconv", "--cached", "-M", "--numstat"];
    run_git(repo_path, &[&DIFF[..], &["-z", "HEAD", "--"]].concat()).or_else(|head_error| {
        if run_git(repo_path, &["rev-parse", "--verify", "--quiet", "HEAD"]).is_ok() {
            return Err(head_error);
        }
        let empty_tree = run_git(repo_path, &["hash-object", "-t", "tree", "--stdin"])?;
        run_git(repo_path, &[&DIFF[..], &["-z", &empty_tree, "--"]].concat())
    })
}

/// How many files `git status` lists, without the per-file line counts
/// [`git_status`] adds. For callers that only show the count.
pub fn git_changed_file_count(repo_path: &Path) -> Result<usize, String> {
    let output = run_git(repo_path, &["status", "--porcelain=v1", "-z"])?;
    Ok(parse_porcelain_status(&output).len())
}

pub fn git_status(repo_path: &Path) -> Result<Vec<GitFileStatus>, String> {
    let output = run_git(repo_path, &["status", "--porcelain=v1", "-z"])?;
    let mut files = parse_porcelain_status(&output);

    let unstaged_stats = unstaged_numstat(repo_path).unwrap_or_default();
    let staged_stats = staged_numstat(repo_path).unwrap_or_default();
    let per_file = parse_numstat_per_file(&unstaged_stats, &staged_stats);
    for file in &mut files {
        if let Some(&(a, d)) = per_file.get(&file.path) {
            file.additions = a;
            file.deletions = d;
        }
    }
    Ok(files)
}

const MAX_FILE_DIFF_LINES: usize = 5_000;
const MAX_FILE_DIFF_BYTES: usize = 512 * 1024;
const MAX_DIFF_STDERR_BYTES: u64 = 16 * 1024;

/// Runs a single-file `git diff` and keeps at most [`MAX_FILE_DIFF_LINES`]
/// lines and [`MAX_FILE_DIFF_BYTES`] bytes. Reading stops at the limit and
/// git is stopped, so the rest is never held in memory.
fn run_git_diff_capped(repo_path: &Path, args: &[&str]) -> Result<FileDiff, String> {
    run_git_diff_capped_to(repo_path, args, MAX_FILE_DIFF_LINES, MAX_FILE_DIFF_BYTES)
}

fn run_git_diff_capped_to(
    repo_path: &Path,
    args: &[&str],
    max_lines: usize,
    max_bytes: usize,
) -> Result<FileDiff, String> {
    use std::io::Read;
    let mut child = git_command_with_args(&["--literal-pathspecs"])
        .args(args)
        .current_dir(repo_path)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::piped())
        .stderr(std::process::Stdio::piped())
        .spawn()
        .map_err(|e| format!("Failed to run git: {e}"))?;
    let mut stderr = child.stderr.take().expect("stderr is piped");
    let stderr_reader = std::thread::spawn(move || {
        let mut head = Vec::new();
        let _ = (&mut stderr).take(MAX_DIFF_STDERR_BYTES).read_to_end(&mut head);
        let _ = std::io::copy(&mut stderr, &mut std::io::sink());
        head
    });
    let mut stdout = std::io::BufReader::new(child.stdout.take().expect("stdout is piped"));
    let read = read_lines_capped(&mut stdout, max_lines, max_bytes);
    drop(stdout);
    if !matches!(read, Ok((_, false))) {
        let _ = child.kill();
    }
    let status = child.wait();
    let (kept, truncated) = read.map_err(|e| format!("Failed to read git diff: {e}"))?;
    let status = status.map_err(|e| format!("Failed to run git: {e}"))?;
    if !truncated && !status.success() {
        let stderr = stderr_reader.join().unwrap_or_default();
        let stderr = String::from_utf8_lossy(&stderr);
        return Err(format!("git {} failed: {}", args.first().unwrap_or(&""), stderr.trim()));
    }
    Ok(FileDiff { diff: String::from_utf8_lossy(&kept).trim_end().to_string(), truncated })
}

fn read_lines_capped(
    reader: &mut impl std::io::BufRead,
    max_lines: usize,
    max_bytes: usize,
) -> std::io::Result<(Vec<u8>, bool)> {
    use std::io::{BufRead, Read};
    let mut kept = Vec::new();
    let mut line = Vec::new();
    let mut lines = 0;
    loop {
        line.clear();
        let budget = (max_bytes - kept.len() + 1) as u64;
        let read = reader.by_ref().take(budget).read_until(b'\n', &mut line)?;
        if read == 0 {
            return Ok((kept, false));
        }
        if lines == max_lines || kept.len() + read > max_bytes {
            return Ok((kept, true));
        }
        kept.extend_from_slice(&line);
        lines += 1;
    }
}

pub fn git_diff(repo_path: &Path, file_path: &str, staged: bool) -> Result<FileDiff, String> {
    if staged {
        run_git_diff_capped(repo_path, &["diff", "--no-ext-diff", "--no-textconv", "--cached", "--", file_path])
    } else {
        run_git_diff_capped(repo_path, &["diff", "--no-ext-diff", "--no-textconv", "--", file_path])
    }
}

pub fn git_diff_stat(repo_path: &Path) -> Result<GitDiffStat, String> {
    let (unstaged_additions, unstaged_deletions) = numstat_totals(&unstaged_numstat(repo_path)?);
    let (staged_additions, staged_deletions) = numstat_totals(&staged_numstat(repo_path)?);
    Ok(GitDiffStat {
        staged_additions,
        staged_deletions,
        unstaged_additions,
        unstaged_deletions,
    })
}

pub fn git_stage(repo_path: &Path, files: &[String]) -> Result<(), String> {
    if files.is_empty() {
        return Ok(());
    }
    // These are names from git status. Without literal pathspecs, selecting
    // a route like [id].tsx can also stage edits in i.tsx and d.tsx.
    let mut args: Vec<&str> = vec!["--literal-pathspecs", "add", "--"];
    args.extend(files.iter().map(|f| f.as_str()));
    run_git(repo_path, &args)?;
    Ok(())
}

pub fn git_unstage(repo_path: &Path, files: &[String]) -> Result<(), String> {
    if files.is_empty() {
        return Ok(());
    }
    let mut args: Vec<&str> = vec!["--literal-pathspecs", "restore", "--staged", "--"];
    args.extend(files.iter().map(|f| f.as_str()));
    if run_git(repo_path, &args).is_err() {
        let mut rm_args: Vec<&str> = vec!["--literal-pathspecs", "rm", "--cached", "--"];
        rm_args.extend(files.iter().map(|f| f.as_str()));
        run_git(repo_path, &rm_args)?;
    }
    Ok(())
}

pub fn git_commit(repo_path: &Path, message: &str) -> Result<(), String> {
    run_git(repo_path, &["commit", "-m", message])?;
    Ok(())
}

pub fn git_push(repo_path: &Path, set_upstream: bool) -> Result<(), String> {
    if set_upstream {
        let branch_name = run_git_permissive(repo_path, &["branch", "--show-current"]);
        if branch_name.is_empty() {
            return Err("Cannot publish: no branch name".to_string());
        }
        run_git(repo_path, &["push", "-u", "origin", &branch_name])?;
    } else {
        run_git(repo_path, &["push"])?;
    }
    Ok(())
}

pub fn git_pull(repo_path: &Path) -> Result<(), String> {
    run_git(repo_path, &["pull", "--rebase"])?;
    Ok(())
}

pub fn git_fetch(repo_path: &Path) -> Result<(), String> {
    run_git(repo_path, &["fetch"])?;
    Ok(())
}

pub fn git_amend_commit(repo_path: &Path, message: Option<&str>) -> Result<(), String> {
    if let Some(msg) = message {
        run_git(repo_path, &["commit", "--amend", "-m", msg])?;
    } else {
        run_git(repo_path, &["commit", "--amend", "--no-edit"])?;
    }
    Ok(())
}

pub fn git_undo_last_commit(repo_path: &Path) -> Result<(), String> {
    run_git(repo_path, &["reset", "--soft", "HEAD~1"])?;
    Ok(())
}

pub fn git_stash_push(repo_path: &Path, include_untracked: bool) -> Result<(), String> {
    if include_untracked {
        run_git(repo_path, &["stash", "push", "--include-untracked"])?;
    } else {
        run_git(repo_path, &["stash", "push"])?;
    }
    Ok(())
}

pub fn git_stash_pop(repo_path: &Path) -> Result<(), String> {
    run_git(repo_path, &["stash", "pop"])?;
    Ok(())
}

pub const CHECKPOINT_REF_PREFIX: &str = "refs/codemux/checkpoints";
pub const PRE_RESTORE_REF_PREFIX: &str = "refs/codemux/pre-restore";
pub const PRE_RESTORE_FAILED_REF_PREFIX: &str = "refs/codemux/pre-restore-failed";
pub const TURN_CHECKPOINT_REF_PREFIX: &str = "refs/codemux/turn-checkpoints";
pub const CHECKPOINT_KEEP_PER_NAMESPACE: usize = 20;

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct GitCheckpoint {
    pub ref_name: String,
    pub snapshot_commit: String,
    pub head_commit: String,
    pub branch: Option<String>,
}

pub fn sanitize_ref_component(raw: &str) -> String {
    let mut out: String = raw
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect();
    out.truncate(100);
    let trimmed = out.trim_matches('-');
    if trimmed.is_empty() {
        "checkpoint".to_string()
    } else {
        trimmed.to_string()
    }
}

pub fn checkpoint_ref_name(thread_id: &str) -> String {
    format!("{CHECKPOINT_REF_PREFIX}/{}", sanitize_ref_component(thread_id))
}

pub fn turn_checkpoint_ref_name(thread_id: &str, turn_index: i64) -> String {
    format!(
        "{TURN_CHECKPOINT_REF_PREFIX}/{}/{turn_index}",
        sanitize_ref_component(thread_id)
    )
}

pub fn pre_restore_ref_name(thread_id: &str) -> String {
    format!("{PRE_RESTORE_REF_PREFIX}/{}", sanitize_ref_component(thread_id))
}

pub fn pre_restore_failed_ref_name(thread_id: &str) -> String {
    format!(
        "{PRE_RESTORE_FAILED_REF_PREFIX}/{}",
        sanitize_ref_component(thread_id)
    )
}

pub fn git_checkpoint_delete_ref(repo_path: &Path, ref_name: &str) -> Result<(), String> {
    run_git(repo_path, &["update-ref", "-d", ref_name]).map(|_| ())
}

fn run_git_with_index(
    repo_path: &Path,
    index_file: &Path,
    args: &[&str],
) -> Result<String, String> {
    let mut cmd = git_command();
    cmd.args(args).env("GIT_INDEX_FILE", index_file).current_dir(repo_path);
    let output = git_output(cmd)?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        return Err(format!(
            "git {} failed: {}",
            args.first().unwrap_or(&""),
            stderr.trim()
        ));
    }
    Ok(String::from_utf8_lossy(&output.stdout).trim_end().to_string())
}

fn copy_mtime(src: &Path, dest: &Path) -> bool {
    let Ok(mtime) = std::fs::metadata(src).and_then(|m| m.modified()) else {
        return false;
    };
    std::fs::OpenOptions::new()
        .write(true)
        .open(dest)
        .and_then(|f| f.set_modified(mtime))
        .is_ok()
}

pub fn git_checkpoint_create(
    repo_path: &Path,
    full_ref: &str,
    message: &str,
) -> Result<Option<GitCheckpoint>, String> {
    let Ok(toplevel) = run_git(repo_path, &["rev-parse", "--show-toplevel"]) else {
        return Ok(None);
    };
    let repo = Path::new(&toplevel);
    let Ok(head) = run_git(repo, &["rev-parse", "HEAD"]) else {
        return Ok(None);
    };
    let branch = {
        let b = run_git_permissive(repo, &["branch", "--show-current"]);
        if b.is_empty() {
            None
        } else {
            Some(b)
        }
    };

    let nanos = std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_nanos())
        .unwrap_or(0);
    static COUNTER: std::sync::atomic::AtomicU64 = std::sync::atomic::AtomicU64::new(0);
    let seq = COUNTER.fetch_add(1, std::sync::atomic::Ordering::Relaxed);
    let tmp_index = std::env::temp_dir().join(format!(
        "codemux-checkpoint-index-{}-{nanos}-{seq}",
        std::process::id()
    ));

    let result = (|| -> Result<String, String> {
        let index_rel = run_git(repo, &["rev-parse", "--git-path", "index"])?;
        let real_index = {
            let p = PathBuf::from(&index_rel);
            if p.is_absolute() {
                p
            } else {
                repo.join(p)
            }
        };
        if real_index.exists() {
            std::fs::copy(&real_index, &tmp_index)
                .map_err(|e| format!("Failed to copy index for checkpoint: {e}"))?;
            if !copy_mtime(&real_index, &tmp_index) {
                let _ = std::fs::remove_file(&tmp_index);
                run_git_with_index(repo, &tmp_index, &["read-tree", "HEAD"])?;
            }
        } else {
            run_git_with_index(repo, &tmp_index, &["read-tree", "HEAD"])?;
        }
        run_git_with_index(repo, &tmp_index, &["add", "-A"])?;
        let tree = run_git_with_index(repo, &tmp_index, &["write-tree"])?;
        let snapshot = run_git(
            repo,
            &[
                "-c",
                "user.name=Codemux",
                "-c",
                "user.email=checkpoint@codemux.invalid",
                "commit-tree",
                &tree,
                "-p",
                &head,
                "-m",
                message,
            ],
        )?;
        run_git(repo, &["update-ref", full_ref, &snapshot])?;
        Ok(snapshot)
    })();
    let _ = std::fs::remove_file(&tmp_index);
    let snapshot_commit = result?;

    Ok(Some(GitCheckpoint {
        ref_name: full_ref.to_string(),
        snapshot_commit,
        head_commit: head,
        branch,
    }))
}

pub fn git_checkpoint_restore(
    repo_path: &Path,
    snapshot_commit: &str,
    head_commit: &str,
    branch: Option<&str>,
    safety_ref: &str,
) -> Result<(), String> {
    git_checkpoint_restore_inner(
        repo_path,
        snapshot_commit,
        head_commit,
        branch,
        Some(safety_ref),
    )
}

pub(crate) fn git_checkpoint_restore_with_existing_safety(
    repo_path: &Path,
    snapshot_commit: &str,
    head_commit: &str,
    branch: Option<&str>,
) -> Result<(), String> {
    git_checkpoint_restore_inner(repo_path, snapshot_commit, head_commit, branch, None)
}

fn git_checkpoint_restore_inner(
    repo_path: &Path,
    snapshot_commit: &str,
    head_commit: &str,
    branch: Option<&str>,
    safety_ref: Option<&str>,
) -> Result<(), String> {
    let toplevel = run_git(repo_path, &["rev-parse", "--show-toplevel"])
        .map_err(|_| "Cannot restore: not a git repository".to_string())?;
    let repo = Path::new(&toplevel);

    for (label, commit) in [("snapshot", snapshot_commit), ("base", head_commit)] {
        run_git(repo, &["cat-file", "-e", &format!("{commit}^{{commit}}")]).map_err(|_| {
            format!(
                "Cannot restore: the checkpoint {label} commit no longer exists (it may have been pruned)"
            )
        })?;
    }

    let current = run_git_permissive(repo, &["branch", "--show-current"]);
    let expected = branch.unwrap_or("");
    if current != expected {
        let cur_label = if current.is_empty() { "(detached)" } else { &current };
        let exp_label = if expected.is_empty() { "(detached)" } else { expected };
        return Err(format!(
            "Cannot restore: the workspace is now on branch '{cur_label}' but the checkpoint was taken on '{exp_label}'. Switch back to that branch first."
        ));
    }

    if let Some(safety_ref) = safety_ref {
        if let Err(error) =
            git_checkpoint_create(repo, safety_ref, "codemux pre-restore safety snapshot")
        {
            eprintln!("[codemux::git] pre-restore safety snapshot failed: {error}");
        }
    }

    run_git(repo, &["read-tree", "--reset", "-u", snapshot_commit])?;
    run_git(repo, &["clean", "-fd"])?;
    run_git(repo, &["reset", "--mixed", head_commit])?;
    Ok(())
}

pub fn git_checkpoint_prune(
    repo_path: &Path,
    namespace: &str,
    keep: usize,
) -> Result<Vec<String>, String> {
    let out = run_git(
        repo_path,
        &[
            "for-each-ref",
            "--sort=-committerdate",
            "--format=%(refname)",
            namespace,
        ],
    )?;
    let mut pruned = Vec::new();
    for ref_name in out.lines().filter(|l| !l.is_empty()).skip(keep) {
        run_git(repo_path, &["update-ref", "-d", ref_name])?;
        pruned.push(ref_name.to_string());
    }
    Ok(pruned)
}

pub fn git_discard_file(repo_path: &Path, file: &str) -> Result<(), String> {
    let restore = run_git(repo_path, &["--literal-pathspecs", "restore", "--", file]);
    if restore.is_ok() {
        return Ok(());
    }
    run_git(repo_path, &["--literal-pathspecs", "clean", "-f", "--", file])?;
    Ok(())
}

pub fn git_commits_ahead(
    repo_path: &Path,
    base: &str,
    limit: usize,
) -> Result<Vec<CommitSummary>, String> {
    let Ok(base_ref) = resolve_base_ref(repo_path, base) else {
        return Ok(Vec::new());
    };

    let range = format!("{base_ref}..HEAD");
    let limit_str = limit.to_string();
    let output = run_git(
        repo_path,
        &[
            "log",
            "--no-merges",
            "--format=%h%x1f%s%x1f%b%x1e",
            "-n",
            &limit_str,
            &range,
        ],
    )?;

    let mut commits = Vec::new();
    for record in output.split('\u{1e}') {
        let record = record.trim_start_matches('\n');
        if record.trim().is_empty() {
            continue;
        }
        let mut fields = record.split('\u{1f}');
        let (Some(short_hash), Some(subject)) = (fields.next(), fields.next()) else {
            continue;
        };
        commits.push(CommitSummary {
            short_hash: short_hash.trim().to_string(),
            subject: subject.trim().to_string(),
            body: fields.next().unwrap_or_default().trim().to_string(),
        });
    }
    Ok(commits)
}

#[derive(Debug, Clone, Default, PartialEq)]
pub struct BranchChangeText {
    pub log: String,
    pub stat: String,
    pub diff: String,
}

pub fn git_branch_change_text(repo_path: &Path, base: &str) -> Result<BranchChangeText, String> {
    let base_ref = resolve_base_ref(repo_path, base)?;
    let merge_base = run_git(repo_path, &["merge-base", "HEAD", &base_ref])?;
    if merge_base.is_empty() {
        return Err("No common ancestor found".to_string());
    }
    let range = format!("{merge_base}..HEAD");
    Ok(BranchChangeText {
        log: run_git(
            repo_path,
            &["log", "--no-merges", "--format=- %s%n%w(0,2,2)%b", "-n", "50", &range],
        )?,
        stat: run_git(repo_path, &["diff", "--no-ext-diff", "--no-textconv", "--stat", &range])?,
        diff: run_git(repo_path, &["diff", "--no-ext-diff", "--no-textconv", &range])?,
    })
}

pub fn git_branch_info(repo_path: &Path) -> Result<GitBranchInfo, String> {
    let branch_name = run_git_permissive(repo_path, &["branch", "--show-current"]);
    let branch = if branch_name.is_empty() {
        None
    } else {
        Some(branch_name)
    };

    let upstream_ref = resolve_upstream_ref(repo_path);
    let has_upstream = upstream_ref.is_some();

    let (ahead, behind) = if let Some(ref u) = upstream_ref {
        let range = format!("HEAD...{u}");
        let rev_list = run_git_permissive(
            repo_path,
            &["rev-list", "--left-right", "--count", &range],
        );
        parse_ahead_behind(&rev_list)
    } else {
        (0, 0)
    };

    Ok(GitBranchInfo {
        branch,
        ahead,
        behind,
        has_upstream,
    })
}

fn parse_porcelain_status(output: &str) -> Vec<GitFileStatus> {
    let mut results = Vec::new();
    let mut records = output.split_terminator('\0');
    while let Some(record) = records.next() {
        if record.len() < 4 {
            continue;
        }
        let index_status = record.as_bytes()[0];
        let worktree_status = record.as_bytes()[1];
        let path = record[3..].to_string();
        if matches!(index_status, b'R' | b'C') || matches!(worktree_status, b'R' | b'C') {
            records.next();
        }

        let (status, conflict_type) = match (index_status, worktree_status) {
            (b'U', b'U') => (FileStatus::Conflicted, Some("both_modified".to_string())),
            (b'A', b'A') => (FileStatus::Conflicted, Some("both_added".to_string())),
            (b'D', b'D') => (FileStatus::Conflicted, Some("both_deleted".to_string())),
            (b'U', b'D') | (b'D', b'U') => (FileStatus::Conflicted, Some("deleted_by_them".to_string())),
            (b'U', b'A') | (b'A', b'U') => (FileStatus::Conflicted, Some("added_by_them".to_string())),
            (b'?', b'?') => (FileStatus::Untracked, None),
            (b'A', _) => (FileStatus::Added, None),
            (b'R', _) | (_, b'R') => (FileStatus::Renamed, None),
            (b'C', _) | (_, b'C') => (FileStatus::Copied, None),
            (b'D', _) | (_, b'D') => (FileStatus::Deleted, None),
            (b'M', _) | (_, b'M') => (FileStatus::Modified, None),
            _ => (FileStatus::Modified, None),
        };

        let (is_staged, is_unstaged) = if status == FileStatus::Conflicted {
            (false, false)
        } else {
            let staged = index_status != b' ' && index_status != b'?';
            let unstaged = worktree_status != b' ';
            (staged, unstaged)
        };

        results.push(GitFileStatus { path, status, is_staged, is_unstaged, additions: 0, deletions: 0, conflict_type });
    }
    results
}

fn parse_numstat_per_file(unstaged: &str, staged: &str) -> std::collections::HashMap<String, (u32, u32)> {
    let mut map = std::collections::HashMap::new();
    for output in [unstaged, staged] {
        let mut records = output.split_terminator('\0');
        while let Some(record) = records.next() {
            let mut fields = record.splitn(3, '\t');
            let (Some(additions), Some(deletions), Some(path)) =
                (fields.next(), fields.next(), fields.next())
            else {
                continue;
            };
            let path = if path.is_empty() {
                let (Some(_old), Some(new)) = (records.next(), records.next()) else {
                    break;
                };
                new
            } else {
                path
            };
            let entry = map.entry(path.to_string()).or_insert((0u32, 0u32));
            entry.0 += additions.parse::<u32>().unwrap_or(0);
            entry.1 += deletions.parse::<u32>().unwrap_or(0);
        }
    }
    map
}

fn numstat_totals(output: &str) -> (u32, u32) {
    parse_numstat_per_file(output, "")
        .values()
        .fold((0, 0), |(adds, dels), (a, d)| (adds + a, dels + d))
}

fn parse_name_status(output: &str) -> Vec<GitFileStatus> {
    let mut files = Vec::new();
    let mut records = output.split_terminator('\0');
    while let Some(status_code) = records.next() {
        let Some(mut path) = records.next() else {
            break;
        };
        let status_code = status_code.as_bytes().first().copied().unwrap_or(b'M');
        if matches!(status_code, b'R' | b'C') {
            let Some(destination) = records.next() else {
                break;
            };
            path = destination;
        }
        let status = match status_code {
            b'A' => FileStatus::Added,
            b'D' => FileStatus::Deleted,
            b'R' => FileStatus::Renamed,
            b'C' => FileStatus::Copied,
            _ => FileStatus::Modified,
        };
        files.push(GitFileStatus {
            path: path.to_string(),
            status,
            is_staged: false,
            is_unstaged: false,
            additions: 0,
            deletions: 0,
            conflict_type: None,
        });
    }
    files
}

fn resolve_base_ref(repo_path: &Path, base_branch: &str) -> Result<String, String> {
    check_refs(&[("base", base_branch)])?;
    let remote_ref = format!("origin/{}", base_branch);
    let (_, _, ok) = run_git_full(repo_path, &["rev-parse", "--verify", &remote_ref])?;
    if ok {
        return Ok(remote_ref);
    }
    let (_, _, ok) = run_git_full(repo_path, &["rev-parse", "--verify", base_branch])?;
    if ok {
        return Ok(base_branch.to_string());
    }
    Err(format!("Branch '{}' not found locally or on origin", base_branch))
}

pub fn git_diff_base_branch(repo_path: &Path, base_branch: &str) -> Result<BaseBranchDiff, String> {
    let base_ref = resolve_base_ref(repo_path, base_branch)?;
    let merge_base = run_git(repo_path, &["merge-base", "HEAD", &base_ref])?;
    if merge_base.is_empty() {
        return Err("No common ancestor found".to_string());
    }

    let range = format!("{}..HEAD", merge_base);
    let name_status = run_git_permissive(repo_path, &["diff", "--name-status", "-z", &range]);
    let mut files = parse_name_status(&name_status);

    let numstat =
        run_git_permissive(repo_path, &["diff", "--no-ext-diff", "--no-textconv", "--numstat", "-z", &range]);
    let stats = parse_numstat_per_file(&numstat, "");
    for file in &mut files {
        if let Some(&(a, d)) = stats.get(&file.path) {
            file.additions = a;
            file.deletions = d;
        }
    }

    Ok(BaseBranchDiff {
        files,
        merge_base_commit: merge_base,
    })
}

pub fn git_diff_base_branch_file(repo_path: &Path, base_branch: &str, file_path: &str) -> Result<FileDiff, String> {
    let base_ref = resolve_base_ref(repo_path, base_branch)?;
    let merge_base = run_git(repo_path, &["merge-base", "HEAD", &base_ref])?;
    if merge_base.is_empty() {
        return Err("No common ancestor found".to_string());
    }
    let range = format!("{}..HEAD", merge_base);
    run_git_diff_capped(repo_path, &["diff", "--no-ext-diff", "--no-textconv", &range, "--", file_path])
}

pub fn git_default_branch(repo_path: &Path) -> Result<String, String> {
    let (stdout, _, ok) = run_git_full(repo_path, &["symbolic-ref", "refs/remotes/origin/HEAD"])?;
    if ok && !stdout.is_empty() {
        if let Some(branch) = stdout.strip_prefix("refs/remotes/origin/") {
            let branch = branch.trim();
            if !branch.is_empty() {
                return Ok(branch.to_string());
            }
        }
    }
    let branches = git_list_branches(repo_path, false).unwrap_or_default();
    if branches.iter().any(|b| b == "main") {
        return Ok("main".to_string());
    }
    if branches.iter().any(|b| b == "master") {
        return Ok("master".to_string());
    }
    Ok("main".to_string())
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct ConflictFile {
    pub path: String,
    pub conflict_type: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct MergeState {
    pub is_merging: bool,
    pub is_rebasing: bool,
    pub merge_head: Option<String>,
    pub conflicted_files: Vec<ConflictFile>,
}

fn resolve_git_dir(repo_path: &Path) -> Result<PathBuf, String> {
    git_path(repo_path, "--git-dir").ok_or_else(|| "could not locate checkout git directory".to_string())
}

pub fn get_merge_state(repo_path: &Path) -> Result<MergeState, String> {
    let git_dir = resolve_git_dir(repo_path)?;

    let is_merging = git_dir.join("MERGE_HEAD").exists();
    let is_rebasing = git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists();

    let merge_head = if is_merging {
        std::fs::read_to_string(git_dir.join("MERGE_HEAD"))
            .ok()
            .map(|s| s.trim().to_string())
    } else {
        None
    };

    let conflicted_files = if is_merging || is_rebasing {
        git_status(repo_path)?
            .into_iter()
            .filter(|f| f.status == FileStatus::Conflicted)
            .map(|f| ConflictFile {
                path: f.path,
                conflict_type: f.conflict_type.unwrap_or_else(|| "both_modified".to_string()),
            })
            .collect()
    } else {
        Vec::new()
    };

    Ok(MergeState { is_merging, is_rebasing, merge_head, conflicted_files })
}

fn check_refs(refs: &[(&str, &str)]) -> Result<(), String> {
    refs.iter().try_for_each(|(field, value)| crate::workspace_service::check_ref_text(field, value))
}

pub fn abort_merge(repo_path: &Path) -> Result<(), String> {
    let git_dir = resolve_git_dir(repo_path)?;
    if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
        run_git(repo_path, &["rebase", "--abort"])?;
    } else {
        run_git(repo_path, &["merge", "--abort"])?;
    }
    Ok(())
}

pub fn continue_merge(repo_path: &Path, message: &str) -> Result<(), String> {
    let git_dir = resolve_git_dir(repo_path)?;
    if git_dir.join("rebase-merge").exists() || git_dir.join("rebase-apply").exists() {
        run_git(repo_path, &["rebase", "--continue"])?;
    } else {
        run_git(repo_path, &["commit", "-m", message])?;
    }
    Ok(())
}

fn read_worktree_listing(command: impl Fn() -> Command) -> Result<(Vec<u8>, u8), String> {
    let run = |args: &[&str]| {
        let mut cmd = command();
        cmd.args(args);
        git_output(cmd)
    };
    let output = run(&["worktree", "list", "--porcelain", "-z"])?;
    if output.status.success() {
        return Ok((output.stdout, 0));
    }
    let output = run(&["worktree", "list", "--porcelain"])?;
    if output.status.success() {
        return Ok((output.stdout, b'\n'));
    }
    Err(format!(
        "git worktree failed: {}",
        String::from_utf8_lossy(&output.stderr).trim()
    ))
}

pub(crate) fn lists_active_worktree(git_dir: &Path, checkout: &Path) -> bool {
    let Ok((listing, separator)) = read_worktree_listing(|| {
        let mut command = git_command();
        command
            .arg("--git-dir")
            .arg(git_dir)
            .env_remove("GIT_COMMON_DIR")
            .env_remove("GIT_WORK_TREE");
        command
    }) else {
        return false;
    };
    let fields: Vec<_> = listing.split(|&byte| byte == separator).collect();
    fields.split(|field| field.is_empty()).any(|record| {
        let path = record
            .first()
            .and_then(|field| field.strip_prefix(b"worktree "))
            .and_then(|path| path_from_git_bytes(path.to_vec()));
        path.is_some_and(|path| dunce::canonicalize(path).is_ok_and(|path| path == checkout))
            && !record.iter().any(|field| {
                *field == b"bare" || *field == b"prunable" || field.starts_with(b"prunable ")
            })
    })
}

/// A path git printed, kept byte for byte where the platform allows it.
fn path_from_git_bytes(bytes: Vec<u8>) -> Option<PathBuf> {
    #[cfg(unix)]
    {
        use std::os::unix::ffi::OsStringExt;
        Some(PathBuf::from(std::ffi::OsString::from_vec(bytes)))
    }
    #[cfg(not(unix))]
    {
        String::from_utf8(bytes).ok().map(PathBuf::from)
    }
}

/// One absolute path from `git rev-parse <flag>` in `dir`, byte for byte
/// (see [`git_line`]).
fn git_path(dir: &Path, flag: &str) -> Option<PathBuf> {
    path_from_git_bytes(git_line(dir, &["rev-parse", "--path-format=absolute", flag])?)
}

fn git_line(dir: &Path, args: &[&str]) -> Option<Vec<u8>> {
    let mut cmd = git_command();
    cmd.args(args).current_dir(dir);
    let output = git_output(cmd)
        .ok()
        .filter(|o| o.status.success())?;
    let mut bytes = output.stdout;
    if bytes.last() == Some(&b'\n') {
        bytes.pop();
        #[cfg(not(unix))]
        if bytes.last() == Some(&b'\r') {
            bytes.pop();
        }
    }
    Some(bytes)
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct BranchDetail {
    pub name: String,
    pub last_commit_unix: i64,
    pub is_local: bool,
    pub is_remote: bool,
    pub is_head: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct WorktreeInfo {
    pub path: String,
    pub branch: Option<String>,
    pub is_bare: bool,
}

pub fn is_git_repo(path: &Path) -> bool {
    run_git(path, &["rev-parse", "--git-dir"]).is_ok()
}

pub fn git_init_repo(path: &Path) -> Result<String, String> {
    run_git(path, &["init"])?;
    run_git(path, &["add", "."])?;
    run_git(path, &["commit", "--allow-empty", "-m", "Initial commit"])?;
    Ok("Repository initialized".to_string())
}

/// Bare `git init` — creates the repository and stops. It never runs
/// `git add` or `git commit`, so no user files are staged and no commit
/// is created (HEAD stays unborn until the user makes their own first
/// commit).
///
/// This is the split-out counterpart of `git_init_repo` above, and the
/// two are intentionally different:
///
/// - `git_init_no_commit` backs the user-facing "Initialize Git"
///   affordance (`use-initialize-git.ts`), which turns an *existing*
///   folder full of the user's own files into a repo on an explicit
///   click. That flow must NEVER stage or commit anything — the folder
///   may hold secrets, `node_modules`, or anything else the user has
///   not vetted, and there is no `.gitignore` yet. Silently committing
///   all of it would be a data-safety footgun.
/// - `git_init_repo` stays commit-ful because its only caller is
///   `create_empty_repo`'s "new empty project" flow, where the folder
///   was just created by us and an initial (empty-ish) commit is the
///   desired starting point.
pub fn git_init_no_commit(path: &Path) -> Result<String, String> {
    run_git(path, &["init"])?;
    Ok("Repository initialized".to_string())
}

pub fn git_list_branches(repo_path: &Path, remote: bool) -> Result<Vec<String>, String> {
    // We use `for-each-ref` with the FULL refname rather than `git branch
    // --format=%(refname:short)`, because `:short` collapses
    // `refs/remotes/<remote>/HEAD` to just `<remote>` (e.g. "origin",
    // "upstream"). That ambiguous short form slips past any "contains HEAD"
    // filter and surfaces in the picker as a phantom branch named after the
    // remote — which then becomes the worktree directory name if selected.
    // Filtering on the full refname's `/HEAD` suffix is unambiguous and
    // works for every remote.
    let pattern = if remote { "refs/remotes/" } else { "refs/heads/" };
    let output = run_git(repo_path, &["for-each-ref", "--format=%(refname)", pattern])?;
    let branches: Vec<String> = output
        .lines()
        .map(|l| l.trim())
        .filter(|l| !l.is_empty() && !l.ends_with("/HEAD"))
        .map(|l| {
            if remote {
                // Strip `refs/remotes/origin/` for origin (preserves prior
                // behavior of bare names), and `refs/remotes/` for any
                // other remote (so e.g. `upstream/master` stays qualified
                // and doesn't collide with origin's branches).
                if let Some(rest) = l.strip_prefix("refs/remotes/origin/") {
                    rest.to_string()
                } else if let Some(rest) = l.strip_prefix("refs/remotes/") {
                    rest.to_string()
                } else {
                    l.to_string()
                }
            } else {
                l.strip_prefix("refs/heads/").unwrap_or(l).to_string()
            }
        })
        .collect();
    Ok(branches)
}

pub fn git_list_branches_detailed(repo_path: &Path) -> Result<Vec<BranchDetail>, String> {
    use std::collections::HashMap;

    let output = run_git(
        repo_path,
        &[
            "for-each-ref",
            "--format=%(refname)\t%(committerdate:unix)",
            "refs/heads/",
            "refs/remotes/origin/",
        ],
    )?;

    let head_branch: Option<String> = run_git(repo_path, &["symbolic-ref", "--short", "-q", "HEAD"])
        .ok()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    let mut map: HashMap<String, BranchDetail> = HashMap::new();

    for line in output.lines() {
        let line = line.trim();
        if line.is_empty() {
            continue;
        }

        let (refname, timestamp_str) = match line.split_once('\t') {
            Some(pair) => pair,
            None => continue,
        };

        if refname.ends_with("/HEAD") {
            continue;
        }

        let (name, is_remote) = if let Some(rest) = refname.strip_prefix("refs/heads/") {
            (rest, false)
        } else if let Some(rest) = refname.strip_prefix("refs/remotes/origin/") {
            (rest, true)
        } else {
            continue;
        };

        let timestamp: i64 = timestamp_str.trim().parse().unwrap_or(0);

        match map.get_mut(name) {
            Some(existing) => {
                if is_remote {
                    existing.is_remote = true;
                } else {
                    existing.is_local = true;
                    if head_branch.as_deref() == Some(name) {
                        existing.is_head = true;
                    }
                }
                if timestamp > existing.last_commit_unix {
                    existing.last_commit_unix = timestamp;
                }
            }
            None => {
                map.insert(
                    name.to_string(),
                    BranchDetail {
                        name: name.to_string(),
                        last_commit_unix: timestamp,
                        is_local: !is_remote,
                        is_remote,
                        is_head: !is_remote && head_branch.as_deref() == Some(name),
                    },
                );
            }
        }
    }

    let mut branches: Vec<BranchDetail> = map.into_values().collect();
    branches.sort_by(|a, b| b.last_commit_unix.cmp(&a.last_commit_unix));

    Ok(branches)
}

/// Find the remote tracking ref for a branch (e.g. `origin/main` for `main`).
/// Find the default branch for the repo (main, master, etc.).
/// `pub` so the cross-device daemon (`remote::workspace`) and the protected-root
/// classifier can reuse the same resolution logic. Does NOT supersede
/// `git_default_branch` — that one is the frontend-facing command with a
/// slightly different fallback (`Ok("main")` instead of `None`). Consolidating
/// the two is a separate follow-up.
///
/// IMPORTANT: this resolver is intentionally *conservative* — `origin/HEAD`,
/// then `main`, then `master`, else `None`. It deliberately does NOT fall back
/// to "whatever branch is currently checked out", because two callers rely on
/// that strictness: `is_protected_repo_root` (a current-branch fallback would
/// protect a root on any branch) and `git_create_worktree` (it checks out the
/// default to *free* a branch — a current-branch fallback would return the very
/// branch it's trying to free). For the looser "best effort, never None for a
/// real repo" form used to stamp the informational `default_branch` column, use
/// [`resolve_default_branch`].
pub fn find_default_branch(repo_path: &Path) -> Option<String> {
    if let Ok(output) = run_git(repo_path, &["symbolic-ref", "refs/remotes/origin/HEAD"]) {
        if let Some(branch) = output.trim().strip_prefix("refs/remotes/origin/") {
            return Some(branch.to_string());
        }
    }
    for candidate in &["main", "master"] {
        if run_git(repo_path, &["rev-parse", "--verify", *candidate]).is_ok() {
            return Some(candidate.to_string());
        }
    }
    None
}

pub fn resolve_default_branch(repo_path: &Path) -> Option<String> {
    if let Some(b) = find_default_branch(repo_path) {
        return Some(b);
    }
    let current = run_git_permissive(repo_path, &["branch", "--show-current"]);
    if current.is_empty() {
        None
    } else {
        Some(current)
    }
}

/// Populate `refs/remotes/origin/HEAD` so [`find_default_branch`]'s
/// `origin/HEAD` probe succeeds for freshly-cloned repos. Runs
/// `git remote set-head origin --auto`.
///
/// **No-op by design when there is no `origin` remote** (e.g. local-only repos
/// adopted via rsync) — calling `set-head` there errors with
/// "No such remote 'origin'". Any failure of the underlying set-head (offline,
/// transient) is swallowed: this only ever *improves* default-branch
/// resolution, never blocks adoption.
pub fn ensure_origin_head(repo_path: &Path) -> Result<(), String> {
    let remotes = run_git_permissive(repo_path, &["remote"]);
    if !remotes.lines().any(|r| r.trim() == "origin") {
        return Ok(());
    }
    let _ = run_git(repo_path, &["remote", "set-head", "origin", "--auto"]);
    Ok(())
}

pub fn checkout_default_branch(repo_path: &Path) -> Result<Option<String>, String> {
    let default = match find_default_branch(repo_path) {
        Some(b) => b,
        None => return Ok(None),
    };
    let current = run_git_permissive(repo_path, &["branch", "--show-current"]);
    if current == default {
        return Ok(Some(default));
    }
    run_git(repo_path, &["checkout", &default])?;
    Ok(Some(default))
}

pub fn find_remote_ref(repo_path: &Path, branch: &str) -> Option<String> {
    if branch.starts_with("origin/") || branch.starts_with("refs/") {
        return Some(branch.to_string());
    }
    let remote_ref = format!("origin/{branch}");
    if run_git(
        repo_path,
        &["rev-parse", "--verify", &format!("refs/remotes/{remote_ref}")],
    )
    .is_ok()
    {
        Some(remote_ref)
    } else {
        None
    }
}

/// Whether `name` spells a full commit id (SHA-1 or SHA-256 hex), which no
/// remote branch fetch can freshen.
pub(crate) fn is_object_id(name: &str) -> bool {
    matches!(name.len(), 40 | 64) && name.bytes().all(|byte| byte.is_ascii_hexdigit())
}

fn is_local_commit(repo_path: &Path, name: &str) -> bool {
    is_object_id(name) && run_git(repo_path, &["cat-file", "-e", &format!("{name}^{{commit}}")]).is_ok()
}

const BASE_FETCH_TIMEOUT_SECS: u64 = 10;

/// Best-effort, scoped `git fetch origin <branch>` so
/// `refs/remotes/origin/<branch>` reflects the true remote tip before a
/// caller resolves it (e.g. as the base of a new workspace branch).
/// Without this, `find_remote_ref` resolves to whatever the last fetch
/// left behind — a potentially stale snapshot of the remote.
///
/// Returns `true` iff the fetch ran and succeeded. Designed to never
/// block or fail worktree creation:
/// - Scoped to a single branch (not every ref) to keep latency low.
/// - Skipped entirely when there is no `origin` remote (local-only repos)
///   or when `branch` is an absolute `refs/...` path.
/// - `origin/<b>` inputs are normalised to `<b>` so callers can pass a
///   base in either form.
/// - `GIT_TERMINAL_PROMPT=0` so git can never hang on a credential prompt.
/// - Killed after [`BASE_FETCH_TIMEOUT_SECS`] if the remote is slow or
///   unreachable (a plain `.output()` would block indefinitely on a
///   half-open connection).
/// - All failures (offline, auth, missing branch) are swallowed — callers
///   fall back to the existing local `origin/<b>` / `<b>` refs.
pub fn fetch_origin_branch(repo_path: &Path, branch: &str) -> bool {
    let branch = match branch.strip_prefix("origin/") {
        Some(rest) => rest,
        None if branch.starts_with("refs/") => return false,
        None => branch,
    };
    if crate::workspace_service::check_ref_text("branch", branch).is_err() {
        return false;
    }
    // Cheap local check first: `git fetch origin` on a repo with no
    // `origin` remote errors immediately, but skipping it avoids spawning
    // a doomed subprocess for the common local-only-repo case.
    let remotes = run_git_permissive(repo_path, &["remote"]);
    if !remotes.lines().any(|r| r.trim() == "origin") {
        return false;
    }
    let Ok(mut child) = git_command()
        .args(["fetch", "--quiet", "--no-tags", "--", "origin", branch])
        .current_dir(repo_path)
        .env("GIT_TERMINAL_PROMPT", "0")
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
    else {
        return false;
    };
    let deadline =
        std::time::Instant::now() + std::time::Duration::from_secs(BASE_FETCH_TIMEOUT_SECS);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return status.success(),
            Ok(None) => {
                if std::time::Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return false;
                }
                std::thread::sleep(std::time::Duration::from_millis(50));
            }
            Err(_) => {
                let _ = child.kill();
                let _ = child.wait();
                return false;
            }
        }
    }
}

/// Returns true iff `git worktree list --porcelain` for `repo_path` contains
/// an entry whose `worktree` line matches `target_path` AND whose `branch`
/// line matches `refs/heads/<branch>` (the form git uses for porcelain
/// output). Used by `git_create_worktree` to short-circuit when the brain
/// re-asks for a worktree that's already on disk and attached to the
/// requested branch.
///
/// The porcelain format groups records by blank lines. Each record looks
/// like:
///   worktree /home/.../<repo>/<branch>
///   HEAD <sha>
///   branch refs/heads/<branch>
///
/// Detached worktrees print `detached` instead of `branch …`; we treat
/// those as non-match because callers always pass a branch name and a
/// detached worktree at the path is not what they asked for.
fn existing_worktree_matches(repo_path: &Path, target_path: &str, branch: &str) -> bool {
    let Ok(output) = run_git(repo_path, &["worktree", "list", "--porcelain"]) else {
        return false;
    };
    let expected_branch_ref = format!("refs/heads/{branch}");
    // Compare paths as `Path`, not `&str`: on Windows `git worktree list`
    // emits forward-slash paths (`C:/Users/...`) while our `target_path`
    // comes from a `PathBuf` and uses backslashes (`C:\Users\...`). A raw
    // string compare never matches there, so the reuse short-circuit in
    // `git_create_worktree` is skipped and git re-runs `worktree add`,
    // failing with `fatal: '<path>' already exists`. `Path` equality
    // treats `/` and `\` as equivalent separators on Windows.
    //
    // Git also records the path in its resolved form, so a path we pass
    // with a Windows 8.3 short name (`C:\Users\RUNNER~1\...`, common under
    // `%TEMP%`) is listed with the long one (`C:/Users/runneradmin/...`).
    // Comparing the canonical forms catches that; the plain `Path`
    // comparison stays for paths that can't be resolved.
    let target = Path::new(target_path);
    let canonical_target = dunce::canonicalize(target).ok();
    let path_matches = |p: &Option<String>| {
        p.as_deref().map(Path::new).is_some_and(|listed| {
            listed == target
                || canonical_target
                    .as_deref()
                    .is_some_and(|wanted| dunce::canonicalize(listed).is_ok_and(|seen| seen == wanted))
        })
    };
    let mut current_path: Option<String> = None;
    let mut current_branch: Option<String> = None;
    for raw in output.lines() {
        let line = raw.trim();
        if line.is_empty() {
            if path_matches(&current_path)
                && current_branch.as_deref() == Some(&expected_branch_ref)
            {
                return true;
            }
            current_path = None;
            current_branch = None;
            continue;
        }
        if let Some(rest) = line.strip_prefix("worktree ") {
            current_path = Some(rest.to_string());
        } else if let Some(rest) = line.strip_prefix("branch ") {
            current_branch = Some(rest.to_string());
        }
    }
    path_matches(&current_path) && current_branch.as_deref() == Some(&expected_branch_ref)
}

/// Recreate a worktree for an EXISTING branch inside a repo that was
/// copied from another machine (e.g. rsynced from a `codemux-remote`
/// host during worktree adoption).
///
/// Such a repo carries the host's worktree admin entries under
/// `.git/worktrees/<name>/`, each pointing at an absolute path that
/// doesn't exist on this machine. Left in place, those stale entries
/// make git think the branch is "already checked out" and refuse a
/// fresh `git worktree add`. We `git worktree prune` first (drops every
/// registration whose path is gone — which is all of them, since they
/// reference the source machine), then add a clean local worktree for
/// the branch via `git_create_worktree`.
///
/// Returns the local worktree path. The branch must already exist in
/// the repo (it came over with the rsync); we attach it, never create.
/// Identity of the git repository a path belongs to, resolved via a
/// single `git rev-parse`. Distinguishes the genuine repo root from a
/// linked worktree, and surfaces the *canonical* root (the main working
/// tree) so the sync layer can treat a repo + its worktrees as one
/// connected unit instead of independent folders.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoRoot {
    pub toplevel: Option<PathBuf>,
    pub common_dir: PathBuf,
    pub is_worktree: bool,
    pub is_bare: bool,
}

impl RepoRoot {
    pub fn canonical_root_path(&self) -> PathBuf {
        if self.common_dir.file_name().and_then(|n| n.to_str()) == Some(".git") {
            self.common_dir
                .parent()
                .map(|p| p.to_path_buf())
                .unwrap_or_else(|| self.common_dir.clone())
        } else {
            self.toplevel
                .clone()
                .unwrap_or_else(|| self.common_dir.clone())
        }
    }
}

pub fn git_canonical_root(path: &Path) -> Option<RepoRoot> {
    let combined = run_git(
        path,
        &[
            "rev-parse",
            "--path-format=absolute",
            "--git-dir",
            "--git-common-dir",
        ],
    )
    .ok()?;
    let mut lines = combined.lines();
    let resolve = |raw: &str| -> Option<PathBuf> {
        let s = raw.trim();
        if s.is_empty() {
            return None;
        }
        let p = PathBuf::from(s);
        Some(if p.is_absolute() { p } else { path.join(p) })
    };
    let git_dir = resolve(lines.next()?)?;
    let common_dir = resolve(lines.next()?)?;

    let is_bare = run_git_permissive(path, &["rev-parse", "--is-bare-repository"]) == "true";
    let toplevel = {
        let raw = run_git_permissive(path, &["rev-parse", "--path-format=absolute", "--show-toplevel"]);
        let t = raw.trim();
        if t.is_empty() {
            None
        } else {
            Some(PathBuf::from(t))
        }
    };

    Some(RepoRoot {
        toplevel,
        is_worktree: git_dir != common_dir,
        common_dir,
        is_bare,
    })
}

/// True when `path` looks like a *divergent full copy* of a repo rather
/// than a genuine linked worktree — the failure mode the repo-unit sync
/// fix targets. A real linked worktree always has a `.git` **file**
/// (a gitdir pointer); a divergent copy has its own `.git` **directory**
/// (its own object store) yet sits under `~/.codemux/worktrees/`, where
/// only linked worktrees are ever supposed to live. So a `.git` directory
/// in that tree is the unmistakable signature of a whole-dir copy (the
/// old default-branch rsync fallback), not a legitimate checkout.
pub fn is_divergent_copy(path: &Path) -> bool {
    let Some(home) = dirs::home_dir() else {
        return false;
    };
    is_divergent_copy_under(path, &home.join(".codemux").join("worktrees"))
}

fn is_divergent_copy_under(path: &Path, worktrees_root: &Path) -> bool {
    path.join(".git").is_dir() && path.starts_with(worktrees_root)
}

/// Why a divergent copy can't be "reconciled away" (its workspace card
/// detached) yet, or `None` if it's safe. Blocks on a dirty working tree or
/// committed-but-unpushed work so a card never silently vanishes while the
/// user has changes in flight. Reconcile never deletes files, so this is a
/// guard against *confusion*, not data loss.
pub fn reconcile_copy_blocker(path: &Path) -> Option<String> {
    if let Ok(files) = git_status(path) {
        if !files.is_empty() {
            return Some(format!(
                "{} uncommitted change(s) — commit or stash first",
                files.len()
            ));
        }
    }
    if let Some(upstream) = resolve_upstream_ref(path) {
        let out = run_git_permissive(
            path,
            &["rev-list", "--count", &format!("{upstream}..HEAD")],
        );
        if let Ok(n) = out.trim().parse::<u64>() {
            if n > 0 {
                return Some(format!("{n} unpushed commit(s) — push first"));
            }
        }
    }
    None
}

pub fn is_protected_repo_root(checkout: &Path, git_branch: Option<&str>) -> bool {
    let Some(info) = git_canonical_root(checkout) else {
        return false;
    };
    if info.is_worktree || info.is_bare {
        return false;
    }
    if is_divergent_copy(checkout) {
        return false;
    }
    match (git_branch, find_default_branch(checkout)) {
        (Some(branch), Some(default)) => branch == default,
        _ => false,
    }
}

#[cfg(test)]
mod repo_root_tests {
    use super::*;
    use std::process::Command;
    use tempfile::TempDir;

    fn run(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("git spawn");
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn init_repo(dir: &Path) {
        run(dir, &["init", "--initial-branch=main"]);
        run(dir, &["config", "user.email", "test@example.com"]);
        run(dir, &["config", "user.name", "Test"]);
        std::fs::write(dir.join("README.md"), "hi").unwrap();
        run(dir, &["add", "."]);
        run(dir, &["commit", "-m", "init"]);
    }

    /// Compare two paths by resolved identity rather than raw string —
    /// git emits forward-slash, non-verbatim paths while Rust's
    /// `canonicalize` yields `\\?\` extended-length paths on Windows and
    /// `/private/var` on macOS. Canonicalising both sides makes the
    /// equality assertions platform-agnostic; we feed git the
    /// non-canonicalised temp path so it never sees a `\\?\` prefix
    /// (which `git worktree add` rejects on Windows).
    fn same_path(a: &Path, b: &Path) -> bool {
        match (std::fs::canonicalize(a), std::fs::canonicalize(b)) {
            (Ok(x), Ok(y)) => x == y,
            _ => a == b,
        }
    }

    #[test]
    fn branch_change_text_covers_only_the_branch() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        run(&repo, &["checkout", "-b", "feature"]);
        std::fs::write(repo.join("feature.txt"), "new line\n").unwrap();
        run(&repo, &["add", "."]);
        run(&repo, &["commit", "-m", "feat: add the feature file", "-m", "Checked by hand."]);

        let text = git_branch_change_text(&repo, "main").expect("change text");
        assert!(text.log.contains("- feat: add the feature file"), "log: {}", text.log);
        assert!(text.log.contains("Checked by hand."), "log: {}", text.log);
        assert!(!text.log.contains("init"), "base commits stay out: {}", text.log);
        assert!(text.stat.contains("feature.txt"), "stat: {}", text.stat);
        assert!(text.diff.contains("+new line"), "diff: {}", text.diff);
        assert!(!text.diff.contains("README.md"), "diff: {}", text.diff);

        assert!(git_branch_change_text(&repo, "no-such-base").is_err());
    }

    #[test]
    fn canonical_root_for_main_checkout_is_itself() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);

        let info = git_canonical_root(&repo).expect("repo root");
        assert!(!info.is_worktree, "main checkout is not a worktree");
        assert!(!info.is_bare);
        assert!(same_path(info.toplevel.as_deref().unwrap(), &repo));
        assert!(same_path(&info.common_dir, &repo.join(".git")));
        assert!(same_path(&info.canonical_root_path(), &repo));
        assert!(git_canonical_root(tmp.path()).is_none(), "non-repo has no root");
    }

    #[test]
    fn canonical_root_for_linked_worktree_points_at_parent() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        let wt = tmp.path().join("wt");
        run(&repo, &["worktree", "add", "-b", "feature", wt.to_str().unwrap()]);

        assert!(wt.join(".git").is_file(), "linked worktree gitfile");

        let info = git_canonical_root(&wt).expect("worktree root");
        assert!(info.is_worktree, "linked worktree detected");
        assert!(same_path(&info.common_dir, &repo.join(".git")));
        assert!(same_path(&info.canonical_root_path(), &repo));
    }

    #[test]
    fn divergent_copy_detected_only_for_git_dir_under_worktrees() {
        let tmp = TempDir::new().unwrap();
        let worktrees = tmp.path().join(".codemux").join("worktrees");

        let copy = worktrees.join("passpage").join("main");
        std::fs::create_dir_all(copy.join(".git")).unwrap();
        assert!(is_divergent_copy_under(&copy, &worktrees));

        let real_wt = worktrees.join("passpage").join("feature");
        std::fs::create_dir_all(&real_wt).unwrap();
        std::fs::write(real_wt.join(".git"), "gitdir: /repo/.git/worktrees/feature\n").unwrap();
        assert!(!is_divergent_copy_under(&real_wt, &worktrees));

        let real_root = tmp.path().join("projects").join("passpage");
        std::fs::create_dir_all(real_root.join(".git")).unwrap();
        assert!(!is_divergent_copy_under(&real_root, &worktrees));
    }

    #[test]
    fn only_the_main_checkout_on_its_default_branch_is_protected() {
        let tmp = TempDir::new().unwrap();
        let root = tmp.path();
        let repo = root.join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        assert!(is_protected_repo_root(&repo, Some("main")));

        let wt = root.join("wt");
        run(&repo, &["worktree", "add", "-b", "feature", wt.to_str().unwrap()]);
        assert!(!is_protected_repo_root(&wt, Some("feature")));

        run(&repo, &["checkout", "-b", "side"]);
        assert!(!is_protected_repo_root(&repo, Some("side")));

        let plain = root.join("plain");
        std::fs::create_dir_all(&plain).unwrap();
        assert!(!is_protected_repo_root(&plain, Some("main")));
    }

    #[test]
    fn resolve_default_branch_falls_back_to_current_for_nonstandard_local_repo() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        run(&repo, &["init", "--initial-branch=trunk"]);
        run(&repo, &["config", "user.email", "t@example.com"]);
        run(&repo, &["config", "user.name", "T"]);
        std::fs::write(repo.join("f"), "x").unwrap();
        run(&repo, &["add", "."]);
        run(&repo, &["commit", "-m", "init"]);

        assert_eq!(find_default_branch(&repo), None);
        assert_eq!(resolve_default_branch(&repo).as_deref(), Some("trunk"));
    }

    #[test]
    fn reconcile_copy_blocker_flags_dirty_allows_clean() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);

        assert!(reconcile_copy_blocker(&repo).is_none());

        std::fs::write(repo.join("README.md"), "changed").unwrap();
        let blocker = reconcile_copy_blocker(&repo).expect("dirty tree blocks");
        assert!(blocker.contains("uncommitted"), "got: {blocker}");
    }

    #[test]
    fn ensure_origin_head_is_noop_without_origin_remote() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        assert!(ensure_origin_head(&repo).is_ok());
        assert_eq!(find_default_branch(&repo).as_deref(), Some("main"));
    }
}

pub fn git_recreate_worktree_for_adopted_repo(
    repo_path: &Path,
    branch: &str,
) -> Result<String, String> {
    let _ = run_git_permissive(repo_path, &["worktree", "prune"]);
    git_create_worktree(repo_path, branch, false, None, None)
}

/// True when `git worktree list` reports a worktree registered at
/// `target_path` for ANY branch. Used to refuse reclaiming a directory
/// git still tracks — removing it would corrupt that worktree.
fn path_is_registered_worktree(repo_path: &Path, target_path: &Path) -> bool {
    let Ok(output) = run_git(repo_path, &["worktree", "list", "--porcelain"]) else {
        return false;
    };
    output.lines().any(|line| {
        line.trim()
            .strip_prefix("worktree ")
            .map(|p| Path::new(p) == target_path)
            .unwrap_or(false)
    })
}

/// Decide whether the directory already sitting at a would-be worktree
/// path is a safe-to-remove leftover: an orphaned Codemux worktree dir
/// whose git registration is already gone, holding nothing but Codemux's
/// own metadata. Returns true ONLY when deleting it cannot lose user data
/// or corrupt a live worktree.
///
/// This unblocks the common case where a previous worktree for the same
/// (often issue-derived) branch was pruned from git's registry but its
/// directory was left on disk: without reclaiming, `git worktree add`
/// dies with `fatal: '<path>' already exists`.
fn is_reclaimable_orphan_worktree(repo_path: &Path, path: &Path) -> bool {
    if path_is_registered_worktree(repo_path, path) {
        return false;
    }
    if path.join(".git").exists() {
        return false;
    }
    // Every top-level entry must be Codemux-owned metadata; anything else
    // (source, configs, the user's edits) makes removal unsafe. An empty
    // directory is trivially reclaimable.
    let Ok(entries) = std::fs::read_dir(path) else {
        return false;
    };
    const CODEMUX_METADATA: &[&str] = &[".codemux"];
    for entry in entries {
        let Ok(entry) = entry else { return false };
        match entry.file_name().to_str() {
            Some(name) if CODEMUX_METADATA.contains(&name) => continue,
            _ => return false,
        }
    }
    true
}

/// The conventional on-disk location `git_create_worktree` derives for a
/// (repo, branch): `~/.codemux/worktrees/<repo-name>/<sanitized-branch>`.
/// Returns `None` when `repo_path` isn't inside a git repository.
///
/// Exposed so callers (the unarchive restore path) can tell whether a
/// recorded worktree path is the conventional one the create flow would
/// target, or an IMPORTED worktree living elsewhere that must be adopted
/// in place — going through `git_create_worktree` for the latter would
/// compute this path and `git worktree add` would die with "<branch> is
/// already used by worktree at <other path>".
pub fn conventional_worktree_path(repo_path: &Path, branch: &str) -> Option<PathBuf> {
    let git_root = crate::config::workspace_config::find_git_root(repo_path)?;
    let repo_name = git_root
        .file_name()
        .map(|n| n.to_string_lossy().to_string())
        .unwrap_or_else(|| "repo".to_string());
    let sanitized_branch = sanitize_branch_for_worktree_path(branch);
    let home = dirs::home_dir();
    // Subprocess fixtures cannot redirect Windows Known Folders through HOME.
    #[cfg(test)]
    let home = std::env::var_os("CODEMUX_TEST_WORKTREE_HOME")
        .map(PathBuf::from)
        .or(home);
    let home = home
        .map(|p| p.to_string_lossy().to_string())
        .unwrap_or_else(|| std::env::temp_dir().to_string_lossy().to_string());
    Some(
        PathBuf::from(&home)
            .join(".codemux")
            .join("worktrees")
            .join(&repo_name)
            .join(&sanitized_branch),
    )
}

pub fn git_create_worktree(
    repo_path: &Path,
    branch: &str,
    new_branch: bool,
    base: Option<&str>,
    pr_number: Option<u32>,
) -> Result<String, String> {
    crate::workspace_service::check_ref_text("branch", branch)?;
    if let Some(base) = base {
        crate::workspace_service::check_ref_text("base", base)?;
    }
    let worktree_path = conventional_worktree_path(repo_path, branch)
        .ok_or_else(|| format!("Not a git repository: {}", repo_path.display()))?;

    if let Some(parent) = worktree_path.parent() {
        std::fs::create_dir_all(parent)
            .map_err(|e| format!("Failed to create worktree directory: {e}"))?;
    }

    let path_str = worktree_path.to_string_lossy().to_string();

    // Reuse path: if the worktree directory already exists, was previously
    // registered with git for the SAME branch, and is still attached
    // (not stale / pruned), short-circuit by returning that path. Without
    // this, calling worktree_create with a previously-used branch errors
    // with `fatal: '<path>' already exists`, the brain falls back to
    // `workspace_create`, the workspace gets a generic "Workspace N"
    // title, and any `initial_prompt` gets dropped because the fallback
    // doesn't run the preset-launch / prompt-injection block in
    // `create_worktree_from_request`. Detect-and-reuse keeps the
    // happy path intact for the Telegram "spin up an agent in this
    // branch" flow even when the worktree is already on disk.
    //
    // Safety: we only reuse when `git worktree list` confirms the
    // existing entry maps to OUR `path_str` AND our `branch`. A path
    // collision against a different branch still errors loudly so the
    // brain doesn't silently attach an agent to the wrong branch.
    if worktree_path.exists() {
        if existing_worktree_matches(repo_path, &path_str, branch) {
            return Ok(path_str);
        }
        if is_reclaimable_orphan_worktree(repo_path, &worktree_path) {
            std::fs::remove_dir_all(&worktree_path).map_err(|e| {
                format!("Failed to reclaim leftover worktree directory '{path_str}': {e}")
            })?;
            let _ = run_git_permissive(repo_path, &["worktree", "prune"]);
        }
    } else {
        // The directory is GONE but git may still carry a stale worktree
        // registration for it — e.g. an archived workspace whose worktree
        // dir was hand-deleted (archiving touches nothing on disk, so the
        // admin entry survives), or any worktree removed with `rm -rf`
        // instead of `git worktree remove`. Without pruning, the
        // `git worktree add` below dies with `fatal: '<path>' is a missing
        // but already registered worktree`. Prune first so the stale
        // registration is cleared and the add recreates cleanly.
        // Permissive: a repo with no stale entries is a no-op.
        let _ = run_git_permissive(repo_path, &["worktree", "prune"]);
    }

    if new_branch {
        if let Some(b) = base.filter(|b| !is_local_commit(repo_path, b)) {
            fetch_origin_branch(repo_path, b);
        }
        let resolved_base = base.map(|b| find_remote_ref(repo_path, b).unwrap_or_else(|| b.to_string()));
        let mut args = vec!["worktree", "add", "-b", branch, &path_str];
        if let Some(ref b) = resolved_base {
            args.push(b.as_str());
        }
        run_git(repo_path, &args)?;
    } else {
        let current = run_git_permissive(repo_path, &["branch", "--show-current"]);
        if current == branch {
            let default = find_default_branch(repo_path).ok_or_else(|| {
                format!("Branch '{branch}' is already checked out. Could not find a default branch to switch to.")
            })?;
            run_git(repo_path, &["checkout", &default]).map_err(|e| {
                format!("Cannot switch repo to '{default}' before creating worktree: {e}")
            })?;
        }

        if find_remote_ref(repo_path, branch).is_none() {
            if run_git(repo_path, &["fetch", "origin", &format!("{branch}:{branch}")]).is_err() {
                if let Some(pr_num) = pr_number {
                    if let Some(refspec) = crate::git_provider::provider_for_path_or_default(repo_path)
                        .fork_pr_fetch_refspec(pr_num, branch)
                    {
                        let _ = run_git(repo_path, &["fetch", "origin", &refspec]);
                    }
                }
            }
        }
        let local_ref = format!("refs/heads/{branch}");
        let remote_ref = find_remote_ref(repo_path, branch).filter(|remote_ref| {
            run_git(repo_path, &["rev-parse", "--verify", "--quiet", &local_ref]).is_err()
                || run_git(repo_path, &["merge-base", "--is-ancestor", &local_ref, remote_ref])
                    .is_ok()
        });
        if let Some(remote_ref) = remote_ref {
            run_git(
                repo_path,
                &["worktree", "add", "-B", branch, &path_str, &remote_ref],
            )?;
        } else {
            run_git(repo_path, &["worktree", "add", &path_str, branch])?;
        }
    }
    refresh_new_worktree_index(&worktree_path);

    Ok(path_str)
}

/// Refreshes a new worktree's index once. `git worktree add` writes the
/// index in the same instant as the files, so git cannot trust their stat
/// data and every status read re-hashes them; Codemux's background reads
/// skip the refresh that would fix it (see [`git_command`]). Best effort:
/// a failure only costs that hashing.
pub(crate) fn refresh_new_worktree_index(worktree: &Path) {
    let _ = run_git_full(worktree, &["update-index", "-q", "--refresh"]);
}

/// Dirty/unpushed guard shared by `git_remove_worktree` (its
/// force=false path) and the close-workspace pre-flight in
/// `commands::workspace::close_workspace_with_worktree_impl`. The
/// pre-flight exists so a refused removal returns BEFORE any workspace
/// teardown — the workspace (and its delete dialog) stay alive for the
/// force escalation.
///
/// CONTRACT: the frontend detects a guard refusal by regex-matching
/// /use force/i on the error message, so the "Use force to override."
/// suffix in both errors is load-bearing. Do not reword it.
pub(crate) fn ensure_worktree_removable(worktree_path: &Path) -> Result<(), String> {
    if !worktree_path.exists() {
        return Ok(());
    }
    let status = run_git(
        worktree_path,
        &["status", "--porcelain", "--untracked-files=all"],
    )
    .map_err(|e| format!("Could not check the worktree for uncommitted changes ({e}). Use force to override."))?;
    let dirty_count = status.lines().filter(|l| !l.is_empty()).count();
    if dirty_count > 0 {
        return Err(format!(
            "Worktree has {dirty_count} uncommitted change(s). Use force to override."
        ));
    }

    // Check for unpushed commits (only if upstream exists)
    let upstream = run_git_permissive(
        worktree_path,
        &["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"],
    );
    if !upstream.is_empty() && !upstream.contains("fatal") {
        let unpushed = run_git(worktree_path, &["log", "@{upstream}..HEAD", "--oneline"])
            .map_err(|e| format!("Could not check the worktree for unpushed commits ({e}). Use force to override."))?;
        let unpushed_count = unpushed.lines().filter(|l| !l.is_empty()).count();
        if unpushed_count > 0 {
            return Err(format!(
                "Worktree has {unpushed_count} unpushed commit(s). Use force to override."
            ));
        }
    }

    Ok(())
}

/// True when `branch` (a shortname like "feature/x") exists as a local
/// branch OR on ANY remote — and NOT merely as a same-named tag.
///
/// A bare `git show-ref --quiet -- <name>` matches by path-component
/// suffix, so it also hits refs/tags/<name>. That let a deleted branch
/// shadowed by an identically-named tag pass the unarchive pre-flight,
/// after which `git worktree add <branch>` would resolve the tag and
/// check it out in DETACHED HEAD instead of the intended branch. We
/// therefore verify the exact ref namespaces: refs/heads/<branch> for
/// local, then refs/remotes/<remote>/<branch> for every remote-tracking
/// ref (tags live in neither namespace, so they can't match). Remotes
/// are enumerated from the ref store itself (not `git remote`) so a
/// remote-tracking ref that exists without a configured remote still
/// counts, matching the previous suffix behavior for non-origin remotes.
pub fn git_branch_exists(repo_path: &Path, branch: &str) -> bool {
    let mut cmd = git_command();
    cmd.args(["show-ref", "--verify", "--quiet", &format!("refs/heads/{branch}")])
        .current_dir(repo_path);
    let local = git_output(cmd)
        .map(|o| o.status.success())
        .unwrap_or(false);
    if local {
        return true;
    }

    let Ok(refs) = run_git(
        repo_path,
        &["for-each-ref", "--format=%(refname)", "refs/remotes"],
    ) else {
        return false;
    };
    refs.lines().any(|refname| {
        refname
            .strip_prefix("refs/remotes/")
            .and_then(|r| r.split_once('/'))
            .map(|(_remote, shortname)| shortname == branch)
            .unwrap_or(false)
    })
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum CommitLoss {
    Allow,
    Refuse,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) enum Kept {
    Checkout(String),
    Branch(String),
}

impl Kept {
    pub(crate) fn into_reason(self) -> String {
        match self {
            Kept::Checkout(reason) | Kept::Branch(reason) => reason,
        }
    }
}

fn main_checkout_of(worktree_path: &Path) -> Result<PathBuf, String> {
    let git_file = worktree_path.join(".git");
    if !git_file.is_file() {
        return Ok(worktree_path.to_path_buf());
    }
    let content = std::fs::read_to_string(&git_file)
        .map_err(|e| format!("Failed to read .git file: {e}"))?;
    let gitdir = content
        .strip_prefix("gitdir: ")
        .unwrap_or(&content)
        .trim();
    Ok(PathBuf::from(gitdir)
        .parent()
        .and_then(|p| p.parent())
        .and_then(|p| p.parent())
        .unwrap_or(worktree_path)
        .to_path_buf())
}

fn deletable_branch(repo_path: &Path, branch: &str) -> bool {
    !["main", "master"].contains(&branch)
        && run_git_permissive(repo_path, &["branch", "--show-current"]) != branch
        && run_git(repo_path, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).is_ok()
}

fn commits_only_on(repo_path: &Path, branch: &str) -> Result<usize, String> {
    let mut args = vec![
        "rev-list".to_string(),
        "--count".into(),
        format!("refs/heads/{branch}"),
        "--not".into(),
        "--remotes".into(),
    ];
    if let Some(default) = resolve_default_branch(repo_path).filter(|default| default != branch) {
        let default = format!("refs/heads/{default}");
        if run_git(repo_path, &["rev-parse", "--verify", "--quiet", &default]).is_ok() {
            args.push(default);
        }
    }
    let args: Vec<&str> = args.iter().map(String::as_str).collect();
    let count = run_git(repo_path, &args)?;
    count
        .trim()
        .parse()
        .map_err(|e| format!("git rev-list gave {count:?}: {e}"))
}

/// How many commits the worktree's HEAD holds that no branch, remote-tracking
/// branch or tag does: ones made on a detached HEAD (`git checkout
/// --detach`, a rebase stopped at an edit). Removing the checkout loses
/// them. A HEAD on a branch holds none.
fn commits_only_at_head(worktree_path: &Path) -> Result<usize, String> {
    let count = run_git(
        worktree_path,
        &["rev-list", "--count", "HEAD", "--not", "--branches", "--remotes", "--tags"],
    )?;
    count
        .trim()
        .parse()
        .map_err(|e| format!("git rev-list gave {count:?}: {e}"))
}

fn head_commits_unkept(worktree_path: &Path) -> Option<String> {
    match commits_only_at_head(worktree_path) {
        Ok(0) => None,
        Ok(count) => Some(format!(
            "The worktree's detached HEAD has {count} commit(s) that no branch, remote branch or tag holds."
        )),
        Err(error) => Some(format!(
            "Could not check that the commits at the worktree's HEAD are kept elsewhere ({error})."
        )),
    }
}

fn branch_commits_unkept(repo_path: &Path, branch: &str) -> Option<String> {
    match commits_only_on(repo_path, branch) {
        Ok(0) => None,
        Ok(count) => Some(format!(
            "Branch '{branch}' has {count} commit(s) that no remote branch or the default branch holds."
        )),
        Err(error) => Some(format!(
            "Could not check that the commits of branch '{branch}' are kept elsewhere ({error})."
        )),
    }
}

/// Refuses to remove the worktree at `worktree_path`, and with `branch` to
/// delete that branch too, while the removal would lose a commit nothing
/// else keeps:
/// - one its detached HEAD made, which no branch, remote branch or tag holds;
/// - one `branch` holds that no remote-tracking branch or the default branch
///   does: never pushed, or pushed and then amended, and not merged.
///
/// Without an upstream, [`ensure_worktree_removable`] sees neither. Like it,
/// this runs before any teardown, so a refusal leaves the workspace as it
/// was. A branch the removal would not delete passes. A check that cannot
/// run refuses.
pub(crate) fn ensure_commits_kept(worktree_path: &Path, branch: Option<&str>) -> Result<(), String> {
    if let Some(unkept) = head_commits_unkept(worktree_path) {
        return Err(format!("{unkept} Put them on a branch first, or keep the worktree."));
    }
    let Some(branch) = branch else {
        return Ok(());
    };
    let repo_path = main_checkout_of(worktree_path)?;
    if !deletable_branch(&repo_path, branch) {
        return Ok(());
    }
    match branch_commits_unkept(&repo_path, branch) {
        Some(unkept) => Err(format!("{unkept} Push or merge them first, or keep the branch.")),
        None => Ok(()),
    }
}

pub fn git_remove_worktree(worktree_path: &Path, branch: Option<&str>, force: bool) -> Result<(), String> {
    remove_worktree(worktree_path, branch, CommitLoss::Allow, force).map(drop)
}

pub(crate) fn remove_worktree(
    worktree_path: &Path,
    branch: Option<&str>,
    commits: CommitLoss,
    force: bool,
) -> Result<Option<Kept>, String> {
    let repo_path = main_checkout_of(worktree_path)?;

    if !force {
        ensure_worktree_removable(worktree_path)?;
    }
    if commits == CommitLoss::Refuse && worktree_path.exists() {
        if let Some(unkept) = head_commits_unkept(worktree_path) {
            let with_branch = branch.map(|branch| format!(" and branch '{branch}'")).unwrap_or_default();
            return Ok(Some(Kept::Checkout(format!(
                "Kept the worktree at {}{with_branch}. {unkept}",
                worktree_path.display()
            ))));
        }
    }

    if force {
        run_git(
            &repo_path,
            &["worktree", "remove", &worktree_path.to_string_lossy(), "--force"],
        )?;
    } else {
        run_git(
            &repo_path,
            &["worktree", "remove", &worktree_path.to_string_lossy()],
        )?;
    }

    if let Some(branch_name) = branch {
        if deletable_branch(&repo_path, branch_name) {
            if commits == CommitLoss::Refuse {
                if let Some(unkept) = branch_commits_unkept(&repo_path, branch_name) {
                    return Ok(Some(Kept::Branch(format!("Kept branch '{branch_name}'. {unkept}"))));
                }
            }
            let _ = run_git(&repo_path, &["branch", "-D", branch_name]);
        }
    }

    Ok(None)
}

pub fn git_list_worktrees(repo_path: &Path) -> Result<Vec<WorktreeInfo>, String> {
    let output = run_git(repo_path, &["worktree", "list", "--porcelain"])?;
    let mut worktrees = Vec::new();
    let mut current_path: Option<String> = None;
    let mut current_branch: Option<String> = None;
    let mut is_bare = false;

    for line in output.lines() {
        if let Some(path) = line.strip_prefix("worktree ") {
            if let Some(p) = current_path.take() {
                worktrees.push(WorktreeInfo {
                    path: p,
                    branch: current_branch.take(),
                    is_bare,
                });
            }
            current_path = Some(path.to_string());
            current_branch = None;
            is_bare = false;
        } else if let Some(branch) = line.strip_prefix("branch refs/heads/") {
            current_branch = Some(branch.to_string());
        } else if line == "bare" {
            is_bare = true;
        }
    }
    if let Some(p) = current_path {
        worktrees.push(WorktreeInfo {
            path: p,
            branch: current_branch,
            is_bare,
        });
    }

    Ok(worktrees)
}

fn parse_ahead_behind(output: &str) -> (u32, u32) {
    let parts: Vec<&str> = output.split_whitespace().collect();
    if parts.len() == 2 {
        let ahead = parts[0].parse::<u32>().unwrap_or(0);
        let behind = parts[1].parse::<u32>().unwrap_or(0);
        (ahead, behind)
    } else {
        (0, 0)
    }
}

pub fn ensure_git_exclude(workspace_dir: &Path, entry: &str) {
    use std::collections::HashSet;
    use std::sync::Mutex;

    static DONE: std::sync::LazyLock<Mutex<HashSet<(PathBuf, String)>>> =
        std::sync::LazyLock::new(|| Mutex::new(HashSet::new()));

    let key = (workspace_dir.to_path_buf(), entry.to_string());
    {
        let set = DONE.lock().unwrap_or_else(|e| e.into_inner());
        if set.contains(&key) {
            return;
        }
    }

    let git_path = workspace_dir.join(".git");

    let git_dir = if git_path.is_dir() {
        git_path
    } else if git_path.is_file() {
        let content = match std::fs::read_to_string(&git_path) {
            Ok(c) => c,
            Err(_) => return,
        };
        let gitdir = match content.strip_prefix("gitdir: ") {
            Some(s) => s.trim(),
            None => return,
        };
        match PathBuf::from(gitdir).parent().and_then(|p| p.parent()) {
            Some(dot_git) => dot_git.to_path_buf(),
            None => return,
        }
    } else {
        return;
    };

    let info_dir = git_dir.join("info");
    let _ = std::fs::create_dir_all(&info_dir);
    let exclude_path = info_dir.join("exclude");

    let already_present = if let Ok(content) = std::fs::read_to_string(&exclude_path) {
        if content.lines().any(|line| line.trim() == entry) {
            true
        } else {
            let prefix = if content.ends_with('\n') { "" } else { "\n" };
            let _ = std::fs::write(&exclude_path, format!("{content}{prefix}{entry}\n"));
            false
        }
    } else {
        let _ = std::fs::write(&exclude_path, format!("{entry}\n"));
        false
    };

    let _ = already_present;
    let mut set = DONE.lock().unwrap_or_else(|e| e.into_inner());
    set.insert(key);
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitize_branch_for_worktree_path_replaces_windows_forbidden_chars() {
        for (input, expected) in [
            ("feat/my-feature", "feat-my-feature"),
            ("a<b", "a-b"),
            ("a>b", "a-b"),
            ("a:b", "a-b"),
            ("a\"b", "a-b"),
            ("a|b", "a-b"),
            ("a?b", "a-b"),
            ("a*b", "a-b"),
            ("a\\b", "a-b"),
            (r#"feat/sub:name<v1>"id"|?*\end"#, "feat-sub-name-v1--id-----end"),
            ("main", "main"),
            ("release-2024.09.01", "release-2024.09.01"),
            ("feat_underscore_branch", "feat_underscore_branch"),
            ("v1.0.0-rc.1", "v1.0.0-rc.1"),
            ("", ""),
            ("///", "---"),
        ] {
            assert_eq!(sanitize_branch_for_worktree_path(input), expected, "input {input:?}");
        }
    }

    #[test]
    fn parse_porcelain_status_handles_common_statuses() {
        let input = "?? untracked.txt\0A  staged-new.txt\0M  modified-staged.txt\0 M modified-unstaged.txt\0MM modified-both.txt\0D  deleted.txt\0 D deleted-unstaged.txt\0R  new-name.txt\0old-name.txt\0C  copy.txt\0source.txt\0M  path with spaces/file name.txt\0?? another file.txt\0";
        let expected = [
            ("untracked.txt", FileStatus::Untracked, false, true),
            ("staged-new.txt", FileStatus::Added, true, false),
            ("modified-staged.txt", FileStatus::Modified, true, false),
            ("modified-unstaged.txt", FileStatus::Modified, false, true),
            ("modified-both.txt", FileStatus::Modified, true, true),
            ("deleted.txt", FileStatus::Deleted, true, false),
            ("deleted-unstaged.txt", FileStatus::Deleted, false, true),
            ("new-name.txt", FileStatus::Renamed, true, false),
            ("copy.txt", FileStatus::Copied, true, false),
            ("path with spaces/file name.txt", FileStatus::Modified, true, false),
            ("another file.txt", FileStatus::Untracked, false, true),
        ];
        let results = parse_porcelain_status(input);
        assert_eq!(results.len(), expected.len());
        for (result, (path, status, staged, unstaged)) in results.iter().zip(expected) {
            assert_eq!(
                (result.path.as_str(), &result.status, result.is_staged, result.is_unstaged),
                (path, &status, staged, unstaged)
            );
        }
        assert!(parse_porcelain_status("").is_empty());
    }

    #[test]
    fn numstat_totals_sums_additions_and_deletions() {
        let input = "10\t5\tsrc/main.rs\x003\t0\tsrc/lib.rs\0-\t-\tbinary-file.png\0\
                     0\t20\told-file.rs\x004\t1\t\0src/old.rs\0src/new.rs\0";

        let (adds, dels) = numstat_totals(input);
        assert_eq!(adds, 17);
        assert_eq!(dels, 26);
        assert_eq!(numstat_totals(""), (0, 0));
    }

    #[test]
    fn parse_numstat_per_file_attaches_stats_to_renamed_path() {
        let map = parse_numstat_per_file("5\t3\t\0src/lib/old.txt\0src/lib/new.txt\0", "4\t1\t\0src/file.txt\0dest/file.txt\0");
        assert_eq!(map.get("src/lib/new.txt"), Some(&(5, 3)));
        assert_eq!(map.get("dest/file.txt"), Some(&(4, 1)));
        assert_eq!(map.get("new.txt"), None);
    }

    #[test]
    fn parse_numstat_per_file_preserves_literal_delimiters_and_sums_both_sides() {
        let map = parse_numstat_per_file("2\t1\tliteral => arrow\tname\n.txt\0", "3\t4\tliteral => arrow\tname\n.txt\0");
        assert_eq!(map.get("literal => arrow\tname\n.txt"), Some(&(5, 5)));
    }

    #[test]
    fn parse_name_status_preserves_paths_and_rename_destinations() {
        let files = parse_name_status("M\0file\twith\nwhitespace \0R100\0old => name\0new -> name\0A\0über.txt\0");
        assert_eq!(files.len(), 3);
        assert_eq!(files[0].path, "file\twith\nwhitespace ");
        assert_eq!(files[1].path, "new -> name");
        assert_eq!(files[1].status, FileStatus::Renamed);
        assert_eq!(files[2].path, "über.txt");
    }

    #[test]
    fn parse_ahead_behind_extracts_counts_and_defaults_on_bad_input() {
        for (input, expected) in [("3\t2", (3, 2)), ("0\t5", (0, 5)), ("12\t0", (12, 0)), ("", (0, 0)), ("error", (0, 0))] {
            assert_eq!(parse_ahead_behind(input), expected, "input {input:?}");
        }
    }

    use tempfile::TempDir;

    fn setup_test_repo() -> (TempDir, PathBuf) {
        let dir = TempDir::new().expect("create temp dir");
        let path = dir.path().to_path_buf();
        run_git(&path, &["init"]).expect("git init");
        run_git(&path, &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "--allow-empty", "-m", "initial"]).expect("initial commit");
        (dir, path)
    }

    #[test]
    fn selected_file_actions_with_inherited_pathspec_modes() {
        let test = "git::tests::selected_file_actions_preserve_edits_in_matching_sibling_names";
        for mode in ["GIT_GLOB_PATHSPECS", "GIT_ICASE_PATHSPECS"] {
            let output = Command::new(std::env::current_exe().unwrap())
                .args(["--exact", test, "--nocapture"])
                .env_remove("GIT_GLOB_PATHSPECS")
                .env_remove("GIT_ICASE_PATHSPECS")
                .env_remove("GIT_LITERAL_PATHSPECS")
                .env_remove("GIT_NOGLOB_PATHSPECS")
                .env(mode, "1")
                .output()
                .unwrap();
            let stdout = String::from_utf8_lossy(&output.stdout);
            assert!(
                output.status.success() && stdout.contains("1 passed"),
                "{mode}: {stdout}\n{}",
                String::from_utf8_lossy(&output.stderr)
            );
        }
    }

    #[test]
    fn selected_file_actions_preserve_edits_in_matching_sibling_names() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        let route = "[id].tsx";
        let sibling = "i.tsx";
        for name in [route, sibling] {
            std::fs::write(repo.join(name), "original\n").unwrap();
        }
        run_git(&repo, &["add", "."]).unwrap();
        git_commit(&repo, "add routes").unwrap();
        std::fs::write(repo.join(route), "route change\n").unwrap();
        std::fs::write(repo.join(sibling), "sibling change\n").unwrap();

        let selected = [route.to_owned()];
        let diff = git_diff(&repo, route, false).unwrap().diff;
        assert!(diff.contains("+route change"));
        assert!(!diff.contains("+sibling change"));
        git_stage(&repo, &selected).unwrap();
        assert_eq!(run_git(&repo, &["diff", "--cached", "--name-only"]).unwrap(), route);

        run_git(&repo, &["add", "."]).unwrap();
        git_unstage(&repo, &selected).unwrap();
        assert_eq!(run_git(&repo, &["diff", "--cached", "--name-only"]).unwrap(), sibling);
        git_unstage(&repo, &[sibling.to_owned()]).unwrap();
        git_discard_file(&repo, route).unwrap();
        assert_eq!(std::fs::read_to_string(repo.join(route)).unwrap(), "original\n");
        assert_eq!(std::fs::read_to_string(repo.join(sibling)).unwrap(), "sibling change\n");
    }

    #[cfg(unix)]
    #[test]
    fn source_control_preserves_unusual_file_names_end_to_end() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        let base = run_git(&repo, &["rev-parse", "HEAD"]).unwrap();
        let names = [
            "über.txt", "line\nbreak.txt", "tab\tname.txt", "\"quoted\".txt",
            "literal -> arrow.txt", "literal => arrow.txt", "trailing-space.txt ",
        ];
        for name in names {
            std::fs::write(repo.join(name), "original\n").unwrap();
        }

        let files = git_status(&repo).unwrap();
        assert_eq!(files.len(), names.len());
        for name in names {
            assert!(files.iter().any(|file| file.path == name), "missing path {name:?}: {files:?}");
        }
        git_stage(&repo, &files.into_iter().map(|file| file.path).collect::<Vec<_>>()).unwrap();
        git_commit(&repo, "add unusual files").unwrap();

        for name in names {
            std::fs::write(repo.join(name), "updated\nextra\n").unwrap();
        }
        let modified = git_status(&repo).unwrap();
        assert_eq!(modified.len(), names.len());
        for name in names {
            let file = modified.iter().find(|file| file.path == name).unwrap();
            assert_eq!((file.additions, file.deletions), (2, 1), "stats for {name:?}");
        }
        git_stage(&repo, &modified.into_iter().map(|file| file.path).collect::<Vec<_>>()).unwrap();
        git_commit(&repo, "update unusual files").unwrap();

        let diff = git_diff_base_branch(&repo, &base).unwrap();
        assert_eq!(diff.files.len(), names.len());
        for name in names {
            let file = diff.files.iter().find(|file| file.path == name).unwrap();
            assert_eq!((file.additions, file.deletions), (2, 0));
        }
        assert!(git_status(&repo).unwrap().is_empty());
    }

    #[test]
    fn diff_stats_match_porcelain_and_never_rewrite_the_index() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        let lines = |n: usize| (1..=n).map(|i| format!("{i}\n")).collect::<String>();
        std::fs::write(repo.join("mod.txt"), lines(100)).unwrap();
        std::fs::write(repo.join("staged.txt"), lines(50)).unwrap();
        std::fs::write(repo.join("rename-me.txt"), lines(200)).unwrap();
        std::fs::write(repo.join("both.txt"), lines(30)).unwrap();
        std::fs::write(repo.join("bin.dat"), b"\0\x01\x02bin").unwrap();
        std::fs::write(repo.join("touched.txt"), "same\n").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        git_commit(&repo, "base").unwrap();

        std::fs::write(repo.join("mod.txt"), lines(120).replace("\n5\n", "\nfive\n")).unwrap();
        std::fs::write(repo.join("staged.txt"), lines(60)).unwrap();
        run_git(&repo, &["add", "staged.txt"]).unwrap();
        run_git(&repo, &["mv", "rename-me.txt", "renamed.txt"]).unwrap();
        std::fs::write(repo.join("renamed.txt"), lines(201)).unwrap();
        run_git(&repo, &["add", "renamed.txt"]).unwrap();
        std::fs::write(repo.join("both.txt"), lines(35)).unwrap();
        run_git(&repo, &["add", "both.txt"]).unwrap();
        std::fs::write(repo.join("both.txt"), lines(40)).unwrap();
        std::fs::write(repo.join("bin.dat"), b"\0\x01\x03bin2").unwrap();
        std::fs::write(repo.join("untracked.txt"), "new\n").unwrap();
        let touched = std::fs::File::options().write(true).open(repo.join("touched.txt")).unwrap();
        touched.set_modified(std::time::SystemTime::now() + std::time::Duration::from_secs(5)).unwrap();
        drop(touched);

        let index = repo.join(".git").join("index");
        let before = (std::fs::read(&index).unwrap(), std::fs::metadata(&index).unwrap().modified().unwrap());
        let stat = git_diff_stat(&repo).unwrap();
        let files = git_status(&repo).unwrap();
        assert_eq!(git_changed_file_count(&repo).unwrap(), files.len());
        let after = (std::fs::read(&index).unwrap(), std::fs::metadata(&index).unwrap().modified().unwrap());
        assert!(before == after, "a status read rewrote the index");

        let porcelain = |args: &[&str]| numstat_totals(&run_git(&repo, args).unwrap());
        assert_eq!((stat.unstaged_additions, stat.unstaged_deletions), porcelain(&["diff", "--numstat", "-z"]));
        assert_eq!((stat.staged_additions, stat.staged_deletions), porcelain(&["diff", "--cached", "--numstat", "-z"]));
        assert_eq!((stat.unstaged_additions, stat.unstaged_deletions), (26, 1));
        assert_eq!((stat.staged_additions, stat.staged_deletions), (16, 0));
        let counts = |path: &str| {
            let file = files.iter().find(|file| file.path == path).unwrap_or_else(|| panic!("{path}: {files:?}"));
            (file.additions, file.deletions)
        };
        assert_eq!(counts("mod.txt"), (21, 1));
        assert_eq!(counts("both.txt"), (10, 0));
        assert_eq!(counts("renamed.txt"), (1, 0));
        assert_eq!(counts("bin.dat"), (0, 0));
        assert_eq!(counts("untracked.txt"), (0, 0));
        assert!(files.iter().all(|file| file.path != "touched.txt"), "{files:?}");
    }

    #[cfg(unix)]
    #[test]
    fn app_diff_reads_skip_repository_diff_programs() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, repo) = setup_test_repo();
        git_config(&repo);
        let base = run_git(&repo, &["rev-parse", "--abbrev-ref", "HEAD"]).unwrap();
        let ran = dir.path().join("driver-ran");
        let driver = dir.path().join("driver");
        std::fs::write(&driver, format!("#!/bin/sh\ntouch '{}'\ncat \"$1\"\n", ran.display())).unwrap();
        std::fs::set_permissions(&driver, std::fs::Permissions::from_mode(0o755)).unwrap();
        std::fs::write(repo.join(".gitattributes"), "*.txt diff=probe\n").unwrap();
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        git_commit(&repo, "base").unwrap();
        run_git(&repo, &["checkout", "-q", "-b", "topic"]).unwrap();
        std::fs::write(repo.join("a.txt"), "two\n").unwrap();
        run_git(&repo, &["add", "a.txt"]).unwrap();
        git_commit(&repo, "topic").unwrap();
        std::fs::write(repo.join("a.txt"), "three\n").unwrap();
        run_git(&repo, &["add", "a.txt"]).unwrap();
        std::fs::write(repo.join("a.txt"), "four\n").unwrap();
        let driver = driver.to_str().unwrap();
        run_git(&repo, &["config", "diff.external", driver]).unwrap();
        run_git(&repo, &["config", "diff.probe.textconv", driver]).unwrap();

        git_status(&repo).unwrap();
        git_diff_stat(&repo).unwrap();
        assert!(git_diff(&repo, "a.txt", false).unwrap().diff.contains("+four"));
        assert!(git_diff(&repo, "a.txt", true).unwrap().diff.contains("+three"));
        assert_eq!(git_diff_base_branch(&repo, &base).unwrap().files.len(), 1);
        assert!(git_diff_base_branch_file(&repo, &base, "a.txt").unwrap().diff.contains("+two"));
        git_branch_change_text(&repo, &base).unwrap();
        assert!(!ran.exists(), "an app diff read started the repository's diff program");

        run_git(&repo, &["diff"]).unwrap();
        assert!(ran.exists());
    }

    #[test]
    fn file_diff_is_capped_on_a_line_boundary() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        std::fs::write(repo.join("big.txt"), "").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        git_commit(&repo, "base").unwrap();
        let body: String = (1..=50).map(|i| format!("line {i}\n")).collect();
        std::fs::write(repo.join("big.txt"), &body).unwrap();

        let whole = git_diff(&repo, "big.txt", false).unwrap();
        assert!(!whole.truncated);
        assert!(whole.diff.ends_with("+line 50"), "{}", whole.diff);

        let args = ["diff", "--", "big.txt"];
        let by_lines = run_git_diff_capped_to(&repo, &args, 10, usize::MAX / 2).unwrap();
        assert!(by_lines.truncated);
        assert_eq!(by_lines.diff.lines().count(), 10);
        assert!(whole.diff.starts_with(&by_lines.diff));

        let by_bytes = run_git_diff_capped_to(&repo, &args, usize::MAX, 200).unwrap();
        assert!(by_bytes.truncated);
        assert!(by_bytes.diff.len() <= 200);
        assert!(whole.diff.starts_with(&format!("{}\n", by_bytes.diff)), "cut mid-line: {:?}", by_bytes.diff);

        std::fs::write(repo.join("big.txt"), "x".repeat(1000)).unwrap();
        let wide = run_git_diff_capped_to(&repo, &args, usize::MAX, 400).unwrap();
        assert!(wide.truncated);
        assert!(!wide.diff.contains("xxx"), "{}", wide.diff);

        assert!(git_diff(&repo.join("missing"), "big.txt", false).is_err());
    }

    #[cfg(unix)]
    #[test]
    fn file_diff_survives_an_external_diff_that_floods_stderr() {
        use std::os::unix::fs::PermissionsExt;
        let (dir, repo) = setup_test_repo();
        git_config(&repo);
        std::fs::write(repo.join("a.txt"), "one\n").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        git_commit(&repo, "base").unwrap();
        std::fs::write(repo.join("a.txt"), "two\n").unwrap();
        let tool = |name: &str, exit: u8| {
            let script = dir.path().join(name);
            let body = format!(
                "#!/bin/sh\nhead -c 300000 /dev/zero | tr '\\000' e >&2\necho \"external diff of $1\"\nexit {exit}\n"
            );
            std::fs::write(&script, body).unwrap();
            std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o755)).unwrap();
            script.to_string_lossy().into_owned()
        };
        let (noisy, failing) = (tool("noisy-diff", 0), tool("failing-diff", 1));

        let read = |external: String| {
            let repo = repo.clone();
            let (sent, received) = std::sync::mpsc::channel();
            std::thread::spawn(move || {
                run_git(&repo, &["config", "diff.external", &external]).unwrap();
                let _ = sent.send(run_git_diff_capped(&repo, &["diff", "--ext-diff", "--", "a.txt"]));
            });
            received.recv_timeout(std::time::Duration::from_secs(30)).expect("the diff read hung")
        };
        let diff = read(noisy).unwrap();
        assert!(!diff.truncated);
        assert_eq!(diff.diff, "external diff of a.txt");
        let error = read(failing).unwrap_err();
        assert!(error.len() < 20 * 1024, "error is {} bytes", error.len());
    }

    /// Before the first commit there is no HEAD: everything staged counts
    /// as added, as porcelain `git diff --cached` reports it.
    #[test]
    fn diff_stats_count_staged_files_on_an_unborn_branch() {
        let dir = TempDir::new().unwrap();
        let repo = dir.path().to_path_buf();
        run_git(&repo, &["init"]).unwrap();
        std::fs::write(repo.join("a.txt"), "one\ntwo\n").unwrap();
        run_git(&repo, &["add", "a.txt"]).unwrap();
        std::fs::write(repo.join("a.txt"), "one\ntwo\nthree\n").unwrap();

        let stat = git_diff_stat(&repo).unwrap();
        assert_eq!((stat.staged_additions, stat.staged_deletions), (2, 0));
        assert_eq!((stat.unstaged_additions, stat.unstaged_deletions), (1, 0));
        let files = git_status(&repo).unwrap();
        assert_eq!(files.len(), 1);
        assert_eq!((files[0].additions, files[0].deletions), (3, 0));
    }

    #[test]
    fn current_branch_reads_checkout_and_ignores_detached_head() {
        let (_dir, repo) = setup_test_repo();
        let head = run_git(&repo, &["branch", "--show-current"]).unwrap();
        assert_eq!(current_branch(&repo), Some(head));

        let wt = git_create_worktree(&repo, "forked", true, None, None).unwrap();
        assert_eq!(current_branch(Path::new(&wt)).as_deref(), Some("forked"));

        run_git(&repo, &["checkout", "--detach"]).unwrap();
        assert_eq!(current_branch(&repo), None);
    }

    #[test]
    fn test_create_and_remove_worktree() {
        let (_dir, repo) = setup_test_repo();
        let wt_path = git_create_worktree(&repo, "feature-test", true, None, None).expect("create worktree");
        assert!(PathBuf::from(&wt_path).exists(), "worktree dir should exist");

        let branches = git_list_branches(&repo, false).expect("list branches");
        assert!(branches.contains(&"feature-test".to_string()), "branch should exist");

        git_remove_worktree(Path::new(&wt_path), Some("feature-test"), true).expect("remove worktree");
        assert!(!PathBuf::from(&wt_path).exists(), "worktree dir should be gone");

        let branches_after = git_list_branches(&repo, false).expect("list branches after");
        assert!(!branches_after.contains(&"feature-test".to_string()), "branch should be deleted");
    }

    /// Restore path "directory gone but branch survives": a worktree dir
    /// hand-deleted (`rm -rf`, not `git worktree remove`) leaves a STALE
    /// worktree registration. Re-creating the worktree for the same branch
    /// must prune that stale entry first — otherwise `git worktree add`
    /// dies with "is a missing but already registered worktree". This is
    /// the unarchive "recreate from surviving branch" case.
    #[test]
    fn test_create_worktree_recreates_after_dir_deleted() {
        let (_dir, repo) = setup_test_repo();
        let wt_path = git_create_worktree(&repo, "survivor-branch", true, None, None)
            .expect("create worktree");
        let wt = PathBuf::from(&wt_path);
        assert!(wt.exists(), "worktree dir should exist after create");

        std::fs::remove_dir_all(&wt).expect("delete worktree dir");
        assert!(!wt.exists(), "worktree dir should be gone");

        let wt_path2 = git_create_worktree(&repo, "survivor-branch", false, None, None)
            .expect("recreate worktree after dir deleted");
        assert_eq!(wt_path2, wt_path, "should recreate at the conventional path");
        let wt2 = PathBuf::from(&wt_path2);
        assert!(wt2.exists(), "recreated worktree dir should exist");
        assert!(
            wt2.join(".git").is_file(),
            "should be a linked worktree (.git file)"
        );
        let current = run_git_permissive(&wt2, &["branch", "--show-current"]);
        assert_eq!(current.trim(), "survivor-branch");

        git_remove_worktree(&wt2, Some("survivor-branch"), true).expect("cleanup");
    }

    #[test]
    fn test_recreate_worktree_for_adopted_repo_prunes_stale_host_entry() {
        // Simulate a repo rsynced from a codemux-remote host during
        // worktree adoption: it carries a worktree admin entry for the
        // branch, but that entry points at the HOST's path, which does
        // not exist on this machine. A naive `git worktree add` for the
        // branch then fails ("already used by worktree"). The recreate
        // helper must prune the stale entry and add a clean local one.
        let (_dir, repo) = setup_test_repo();
        run_git(&repo, &["branch", "adopted-feature"]).expect("create branch");
        let ghost = _dir.path().join("ghost-host-worktree");
        run_git(
            &repo,
            &["worktree", "add", &ghost.to_string_lossy(), "adopted-feature"],
        )
        .expect("add ghost worktree");
        std::fs::remove_dir_all(&ghost).expect("delete ghost worktree dir");

        let wt_path = git_recreate_worktree_for_adopted_repo(&repo, "adopted-feature")
            .expect("recreate worktree for adopted repo");
        let wt = PathBuf::from(&wt_path);
        assert!(wt.exists(), "recreated worktree dir should exist");
        assert!(wt.join(".git").is_file(), "should be a linked worktree (.git file)");

        let current = run_git_permissive(&wt, &["branch", "--show-current"]);
        assert_eq!(current.trim(), "adopted-feature");

        let _ = git_remove_worktree(&wt, Some("adopted-feature"), true);
    }

    #[test]
    fn test_create_worktree_existing_branch() {
        let (_dir, repo) = setup_test_repo();
        run_git(&repo, &["branch", "existing-branch"]).expect("create branch");

        let wt_path = git_create_worktree(&repo, "existing-branch", false, None, None).expect("create worktree");
        assert!(PathBuf::from(&wt_path).exists());

        let info = git_branch_info(Path::new(&wt_path)).expect("branch info");
        assert_eq!(info.branch.as_deref(), Some("existing-branch"));

        git_remove_worktree(Path::new(&wt_path), Some("existing-branch"), true).expect("cleanup");
    }

    // ── Worktree reuse (worktree_create resilience) ─────────────────
    //
    // Regression coverage for the bug where calling `worktree_create`
    // with `new_branch=false` against a branch whose Codemux worktree
    // directory already existed would error with `fatal: '<path>'
    // already exists`. The brain's natural fallback (calling
    // `workspace_create` with the same path) produced a workspace with
    // generic "Workspace N" title and silently dropped `initial_prompt`
    // because the fallback skips the preset-launch + prompt-injection
    // block in `create_worktree_from_request`.
    //
    // Fix: `git_create_worktree` now detects when the requested worktree
    // path is already registered against the requested branch and
    // returns Ok early. The downstream impl then runs the same title-
    // setting + prompt-injection code path as a fresh creation.

    /// A unique random branch name per test run so parallel cargo test
    /// processes don't collide on `~/.codemux/worktrees/<repo>/<branch>`
    /// (the path `git_create_worktree` derives from the branch).
    fn unique_branch(label: &str) -> String {
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap_or_default()
            .as_nanos();
        format!("worktree-reuse-{label}-{}-{nanos}", std::process::id())
    }

    #[test]
    fn worktree_create_reuses_existing_path_for_same_branch() {
        let (_dir, repo) = setup_test_repo();
        let branch = unique_branch("same");
        run_git(&repo, &["branch", &branch]).expect("create branch");

        let first = git_create_worktree(&repo, &branch, false, None, None)
            .expect("first worktree create");
        assert!(PathBuf::from(&first).exists(), "worktree dir should exist after first call");

        // Second call MUST NOT error with `already exists`. It must
        // return the same path so the downstream impl can run its
        // preset-launch and prompt-injection block on the workspace
        // it creates for this reused worktree.
        let second = git_create_worktree(&repo, &branch, false, None, None)
            .expect("second call must reuse, not error");
        assert_eq!(
            first, second,
            "reused worktree should return the same path"
        );

        git_remove_worktree(Path::new(&first), Some(&branch), true).expect("cleanup");
    }

    #[test]
    fn worktree_create_does_not_reuse_path_for_different_branch() {
        let (_dir, repo) = setup_test_repo();
        let branch_a = unique_branch("wrong-a");
        let branch_b = unique_branch("wrong-b");
        run_git(&repo, &["branch", &branch_a]).expect("create branch a");
        run_git(&repo, &["branch", &branch_b]).expect("create branch b");

        let wt_a = git_create_worktree(&repo, &branch_a, false, None, None)
            .expect("worktree a");

        assert!(
            !existing_worktree_matches(&repo, &wt_a, &branch_b),
            "porcelain check must refuse to match a path that's registered against a different branch"
        );
        assert!(
            existing_worktree_matches(&repo, &wt_a, &branch_a),
            "porcelain check must match a path that's registered against the requested branch"
        );

        git_remove_worktree(Path::new(&wt_a), Some(&branch_a), true).expect("cleanup");
    }

    /// Git lists a worktree by its resolved path. A caller that names the
    /// same directory another way (a Windows 8.3 short name under %TEMP%;
    /// here a symlinked parent) must still find it, or the second create
    /// re-runs `git worktree add` and fails with `already exists`.
    #[cfg(unix)]
    #[test]
    fn existing_worktree_matches_a_path_named_another_way() {
        let (dir, repo) = setup_test_repo();
        let branch = unique_branch("alias");
        let real = dir.path().join("checkouts");
        std::fs::create_dir(&real).unwrap();
        let worktree = real.join("wt");
        run_git(&repo, &["worktree", "add", "-b", &branch, worktree.to_str().unwrap()]).expect("worktree add");
        let alias = dir.path().join("alias");
        std::os::unix::fs::symlink(&real, &alias).unwrap();
        let named_otherwise = alias.join("wt");
        assert!(existing_worktree_matches(&repo, named_otherwise.to_str().unwrap(), &branch));
        assert!(!existing_worktree_matches(&repo, named_otherwise.to_str().unwrap(), "some-other-branch"));
    }

    #[test]
    fn worktree_create_reclaims_orphan_leftover_dir() {
        let (_dir, repo) = setup_test_repo();
        let branch = unique_branch("orphan");
        run_git(&repo, &["branch", &branch]).expect("create branch");

        let wt_path =
            git_create_worktree(&repo, &branch, false, None, None).expect("first create");
        run_git(&repo, &["worktree", "remove", "--force", &wt_path])
            .expect("remove worktree, keep branch");
        assert!(!PathBuf::from(&wt_path).exists(), "dir gone after remove");

        let orphan = PathBuf::from(&wt_path);
        std::fs::create_dir_all(orphan.join(".codemux")).expect("mk .codemux");
        std::fs::write(orphan.join(".codemux").join("index.json"), "{}").expect("write metadata");

        let again = git_create_worktree(&repo, &branch, false, None, None)
            .expect("must reclaim orphan, not error with 'already exists'");
        assert_eq!(again, wt_path, "reclaimed path matches the original");
        assert!(
            PathBuf::from(&again).join(".git").is_file(),
            "reclaimed dir is now a real linked worktree"
        );

        git_remove_worktree(Path::new(&again), Some(&branch), true).expect("cleanup");
    }

    #[test]
    fn is_reclaimable_orphan_worktree_distinguishes_safe_from_unsafe() {
        let (_dir, repo) = setup_test_repo();
        let tmp = TempDir::new().expect("tmp");

        let empty = tmp.path().join("empty");
        std::fs::create_dir_all(&empty).unwrap();
        assert!(is_reclaimable_orphan_worktree(&repo, &empty), "empty dir is reclaimable");

        let meta_only = tmp.path().join("meta");
        std::fs::create_dir_all(meta_only.join(".codemux")).unwrap();
        std::fs::write(meta_only.join(".codemux").join("index.json"), "{}").unwrap();
        assert!(
            is_reclaimable_orphan_worktree(&repo, &meta_only),
            "Codemux-metadata-only dir is reclaimable"
        );

        let with_user = tmp.path().join("userdata");
        std::fs::create_dir_all(&with_user).unwrap();
        std::fs::write(with_user.join("main.rs"), "fn main() {}").unwrap();
        assert!(
            !is_reclaimable_orphan_worktree(&repo, &with_user),
            "a dir with user files must never be reclaimed"
        );

        let with_git = tmp.path().join("hasgit");
        std::fs::create_dir_all(&with_git).unwrap();
        std::fs::write(with_git.join(".git"), "gitdir: /somewhere").unwrap();
        assert!(
            !is_reclaimable_orphan_worktree(&repo, &with_git),
            "a dir with a .git entry must never be reclaimed"
        );

        let branch = unique_branch("registered");
        run_git(&repo, &["branch", &branch]).unwrap();
        let wt = git_create_worktree(&repo, &branch, false, None, None).unwrap();
        assert!(
            !is_reclaimable_orphan_worktree(&repo, Path::new(&wt)),
            "a registered worktree must never be reclaimed"
        );
        git_remove_worktree(Path::new(&wt), Some(&branch), true).unwrap();
    }

    #[test]
    fn test_create_worktree_with_base_branch() {
        let (_dir, repo) = setup_test_repo();
        run_git(&repo, &["checkout", "-b", "develop"]).expect("create develop");
        std::fs::write(repo.join("dev.txt"), "dev content").expect("write file");
        run_git(&repo, &["add", "dev.txt"]).expect("stage");
        run_git(&repo, &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "dev commit"]).expect("commit");
        let _ = run_git(&repo, &["checkout", "master"])
            .or_else(|_| run_git(&repo, &["checkout", "main"]));

        let wt_path = git_create_worktree(&repo, "feature-from-dev", true, Some("develop"), None).expect("create worktree");
        assert!(PathBuf::from(&wt_path).join("dev.txt").exists(), "should have develop's file");

        git_remove_worktree(Path::new(&wt_path), Some("feature-from-dev"), true).expect("cleanup");
    }

    fn setup_stale_clone_with_remote(tag: &str) -> (TempDir, PathBuf, String) {
        let dir = TempDir::new().expect("create temp dir");
        let root = dir.path().to_path_buf();

        let seed = root.join("seed");
        std::fs::create_dir_all(&seed).expect("mkdir seed");
        run_git(&seed, &["init", "--initial-branch=main"]).expect("init seed");
        run_git(&seed, &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "--allow-empty", "-m", "initial"]).expect("seed commit");

        let bare = root.join("origin.git");
        run_git(&root, &["clone", "--bare", seed.to_str().unwrap(), bare.to_str().unwrap()]).expect("clone bare");
        let local = root.join(format!("local-{tag}"));
        run_git(&root, &["clone", bare.to_str().unwrap(), local.to_str().unwrap()]).expect("clone local");
        let publisher = root.join("publisher");
        run_git(&root, &["clone", bare.to_str().unwrap(), publisher.to_str().unwrap()]).expect("clone publisher");
        run_git(&publisher, &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "--allow-empty", "-m", "remote-only"]).expect("publisher commit");
        run_git(&publisher, &["push", "origin", "main"]).expect("publisher push");

        let remote_tip = run_git(&bare, &["rev-parse", "main"]).expect("bare tip");
        let stale = run_git(&local, &["rev-parse", "refs/remotes/origin/main"]).expect("local origin/main");
        assert_ne!(stale, remote_tip, "precondition: local origin/main must be stale");
        (dir, local, remote_tip)
    }

    // Issue #76: a new workspace branch must start from the LATEST remote
    // commit of its base, not the stale `origin/<base>` snapshot left by
    // the last fetch. `git_create_worktree` now runs a scoped
    // `git fetch origin <base>` before resolving the base ref.
    #[test]
    fn test_new_branch_worktree_starts_from_freshly_fetched_origin_base() {
        let (_dir, local, remote_tip) = setup_stale_clone_with_remote("fresh");

        let wt_path = git_create_worktree(&local, "fresh-base-test", true, Some("main"), None)
            .expect("create worktree");
        let head = run_git(Path::new(&wt_path), &["rev-parse", "HEAD"]).expect("worktree HEAD");
        assert_eq!(
            head, remote_tip,
            "new branch should start at the freshly-fetched remote tip, not the stale origin/main"
        );

        git_remove_worktree(Path::new(&wt_path), Some("fresh-base-test"), true).expect("cleanup");
    }

    #[test]
    fn test_new_branch_worktree_offline_falls_back_to_stale_origin_ref() {
        let (_dir, local, remote_tip) = setup_stale_clone_with_remote("offline");
        let stale = run_git(&local, &["rev-parse", "refs/remotes/origin/main"]).expect("stale ref");

        run_git(&local, &["remote", "set-url", "origin", "/nonexistent/codemux-test-origin.git"])
            .expect("set-url");

        let wt_path = git_create_worktree(&local, "offline-base-test", true, Some("main"), None)
            .expect("worktree creation must not hard-fail when the remote is unreachable");
        let head = run_git(Path::new(&wt_path), &["rev-parse", "HEAD"]).expect("worktree HEAD");
        assert_eq!(head, stale, "offline fallback should use the existing (stale) origin/main");
        assert_ne!(head, remote_tip, "remote tip is unreachable offline");

        git_remove_worktree(Path::new(&wt_path), Some("offline-base-test"), true).expect("cleanup");
    }

    #[test]
    fn create_worktree_from_commit_id_skips_origin_fetch() {
        if crate::test_isolation::isolated("git::tests::create_worktree_from_commit_id_skips_origin_fetch") {
            return;
        }
        let (sha1, sha256) = ("0123456789abcdef".repeat(4), "ABCDEF0123456789".repeat(4));
        assert!(is_object_id(&sha1[..40]) && is_object_id(&sha256));
        let (short, long, not_hex) = ("a".repeat(39), "a".repeat(41), "g".repeat(40));
        for name in ["main", "", short.as_str(), long.as_str(), not_hex.as_str()] {
            assert!(!is_object_id(name), "{name}");
        }

        let (_dir, repo) = setup_test_repo();
        let base = run_git(&repo, &["rev-parse", "HEAD"]).unwrap();
        run_git(&repo, &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "--allow-empty", "-m", "after the base"]).unwrap();
        run_git(&repo, &["remote", "add", "origin", "file:///nonexistent/codemux-origin.git"]).unwrap();
        let fetch_head = repo.join(".git").join("FETCH_HEAD");
        assert!(!fetch_head.exists());

        let started = std::time::Instant::now();
        let wt_path = git_create_worktree(&repo, "from-commit", true, Some(&base), None)
            .expect("create worktree from a commit");
        let elapsed = started.elapsed();
        let head = run_git(Path::new(&wt_path), &["rev-parse", "HEAD"]).unwrap();
        git_remove_worktree(Path::new(&wt_path), Some("from-commit"), true).expect("cleanup");
        assert_eq!(head, base, "the worktree starts at exactly that commit");
        assert!(!fetch_head.exists(), "a commit base never fetches");
        assert!(
            elapsed < std::time::Duration::from_secs(BASE_FETCH_TIMEOUT_SECS / 2),
            "a commit base must not wait on origin: {elapsed:?}"
        );
    }

    #[test]
    fn create_worktree_from_an_origin_only_commit_fetches_it() {
        if crate::test_isolation::isolated("git::tests::create_worktree_from_an_origin_only_commit_fetches_it") {
            return;
        }
        let (_dir, local, remote_tip) = setup_stale_clone_with_remote("origin-commit");
        assert!(
            run_git(&local, &["cat-file", "-e", &format!("{remote_tip}^{{commit}}")]).is_err(),
            "precondition: only origin has the commit"
        );

        let wt_path = git_create_worktree(&local, "from-origin-commit", true, Some(&remote_tip), None)
            .expect("a commit only origin has is fetched by id");
        let head = run_git(Path::new(&wt_path), &["rev-parse", "HEAD"]).unwrap();
        git_remove_worktree(Path::new(&wt_path), Some("from-origin-commit"), true).expect("cleanup");
        assert_eq!(head, remote_tip);
    }

    #[test]
    fn option_shaped_branch_or_base_never_reaches_git() {
        let (dir, local, _tip) = setup_stale_clone_with_remote("inject");
        let marker = dir.path().join("pwned");
        let payload = format!("--upload-pack=touch {};#", marker.display());

        for (branch, base) in [
            (payload.as_str(), None),
            ("ok-branch", Some(payload.as_str())),
            ("", None),
            ("bad\nname", None),
        ] {
            for new_branch in [false, true] {
                let err = git_create_worktree(&local, branch, new_branch, base, None)
                    .expect_err("an option-shaped name must be refused");
                assert!(err.starts_with("invalid_input:"), "{branch:?}/{base:?}: {err}");
            }
        }
        assert!(!marker.exists(), "git must never have run the payload");
    }

    #[test]
    fn fetch_origin_branch_updates_remote_tracking_ref() {
        let (_dir, local, remote_tip) = setup_stale_clone_with_remote("fetch");
        assert!(fetch_origin_branch(&local, "origin/main"), "fetch should succeed");
        let updated = run_git(&local, &["rev-parse", "refs/remotes/origin/main"]).expect("ref");
        assert_eq!(updated, remote_tip, "origin/main should now be at the true remote tip");
    }

    #[test]
    fn fetch_origin_branch_never_passes_an_option_shaped_name_after_normalising() {
        let (dir, local, _tip) = setup_stale_clone_with_remote("fetch-inject");
        let marker = dir.path().join("pwned");
        let payload = format!("origin/--upload-pack=touch {};#", marker.display());

        assert!(!fetch_origin_branch(&local, &payload));
        assert!(!marker.exists(), "git must never have run the payload");

        let _ = git_create_worktree(&local, "inject-base", true, Some(&payload), None);
        assert!(!marker.exists(), "git must never have run the payload");
    }

    #[test]
    fn fetch_origin_branch_skips_missing_origin_and_absolute_or_empty_refs() {
        let (_dir, repo) = setup_test_repo();
        assert!(!fetch_origin_branch(&repo, "main"), "no origin remote → no fetch");
        assert!(!fetch_origin_branch(&repo, "refs/heads/main"));
        assert!(!fetch_origin_branch(&repo, ""));
        assert!(!fetch_origin_branch(&repo, "origin/"));
    }

    #[test]
    fn test_list_worktrees() {
        let (_dir, repo) = setup_test_repo();
        let wt1 = git_create_worktree(&repo, "wt-one", true, None, None).expect("create wt1");
        let wt2 = git_create_worktree(&repo, "wt-two", true, None, None).expect("create wt2");

        let worktrees = git_list_worktrees(&repo).expect("list worktrees");
        assert!(worktrees.len() >= 3, "should have main + 2 worktrees, got {}", worktrees.len());

        let branches: Vec<Option<&str>> = worktrees.iter().map(|w| w.branch.as_deref()).collect();
        assert!(branches.iter().any(|b| *b == Some("wt-one")), "should include wt-one");
        assert!(branches.iter().any(|b| *b == Some("wt-two")), "should include wt-two");

        git_remove_worktree(Path::new(&wt1), Some("wt-one"), true).expect("cleanup wt1");
        git_remove_worktree(Path::new(&wt2), Some("wt-two"), true).expect("cleanup wt2");
    }

    #[test]
    fn test_list_branches_detailed_basic() {
        let (_dir, repo) = setup_test_repo();
        run_git(&repo, &["branch", "feature-a"]).expect("create feature-a");
        run_git(&repo, &["branch", "feature-b"]).expect("create feature-b");

        let branches = git_list_branches_detailed(&repo).expect("list detailed");
        assert!(branches.len() >= 3, "should have main/master + 2 features, got {}", branches.len());

        let feature_a = branches.iter().find(|b| b.name == "feature-a").expect("feature-a present");
        assert!(feature_a.is_local, "feature-a should be local");
        assert!(!feature_a.is_remote, "feature-a should not be remote");
        assert!(feature_a.last_commit_unix > 0, "timestamp should be positive");
    }

    #[test]
    fn test_list_branches_detailed_flags_checked_out_branch() {
        let (_dir, repo) = setup_test_repo();
        let head = run_git(&repo, &["symbolic-ref", "--short", "HEAD"]).expect("head");
        let head = head.trim().to_string();

        let branches = git_list_branches_detailed(&repo).expect("list detailed");
        let flagged: Vec<&str> = branches.iter().filter(|b| b.is_head).map(|b| b.name.as_str()).collect();
        assert_eq!(flagged, vec![head.as_str()], "only the checked-out branch is head");

        run_git(&repo, &["checkout", "-b", "other"]).expect("create other");
        let branches = git_list_branches_detailed(&repo).expect("list detailed after checkout");
        let other = branches.iter().find(|b| b.name == "other").expect("other present");
        assert!(other.is_head, "other should be head after checkout");
        let previous = branches.iter().find(|b| b.name == head).expect("previous branch present");
        assert!(!previous.is_head, "{head} should no longer be head");

        run_git(&repo, &["checkout", "--detach"]).expect("detach");
        let branches = git_list_branches_detailed(&repo).expect("list detailed detached");
        assert!(branches.iter().all(|b| !b.is_head), "detached HEAD flags no branch");
    }

    #[test]
    fn test_list_branches_detailed_dedups_local_and_remote_and_keeps_remote_only() {
        let (_dir, local, _remote) = setup_test_repo_with_remote();

        run_git(&local, &["checkout", "-b", "shared-branch"]).expect("create branch");
        std::fs::write(local.join("shared.txt"), "content").expect("write");
        run_git(&local, &["add", "shared.txt"]).expect("add");
        run_git(
            &local,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "shared commit"],
        ).expect("commit");
        run_git(&local, &["push", "-u", "origin", "shared-branch"]).expect("push");

        run_git(&local, &["checkout", "-b", "remote-only"]).expect("create branch");
        run_git(
            &local,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "--allow-empty", "-m", "remote commit"],
        ).expect("commit");
        run_git(&local, &["push", "-u", "origin", "remote-only"]).expect("push");
        run_git(&local, &["checkout", "shared-branch"]).expect("switch back");
        run_git(&local, &["branch", "-D", "remote-only"]).expect("delete local");

        let branches = git_list_branches_detailed(&local).expect("list detailed");
        let shared: Vec<&BranchDetail> = branches.iter().filter(|b| b.name == "shared-branch").collect();
        assert_eq!(shared.len(), 1, "should be deduplicated to one entry, got {}", shared.len());
        assert!(shared[0].is_local, "should be marked local");
        assert!(shared[0].is_remote, "should be marked remote");
        let remote_only = branches.iter().find(|b| b.name == "remote-only").expect("remote-only present");
        assert!(!remote_only.is_local, "should not be local");
        assert!(remote_only.is_remote, "should be remote");
    }

    #[test]
    fn test_list_branches_detailed_sorted_by_recency() {
        let (_dir, repo) = setup_test_repo();

        run_git(&repo, &["checkout", "-b", "old-branch"]).expect("create old");
        std::fs::write(repo.join("old.txt"), "old").expect("write");
        run_git(&repo, &["add", "old.txt"]).expect("add");
        run_git(
            &repo,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "old"],
        ).expect("commit old");

        std::thread::sleep(std::time::Duration::from_secs(1));

        run_git(&repo, &["checkout", "-b", "new-branch"]).expect("create new");
        std::fs::write(repo.join("new.txt"), "new").expect("write");
        run_git(&repo, &["add", "new.txt"]).expect("add");
        run_git(
            &repo,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "new"],
        ).expect("commit new");

        let branches = git_list_branches_detailed(&repo).expect("list detailed");
        let new_idx = branches.iter().position(|b| b.name == "new-branch").expect("new-branch present");
        let old_idx = branches.iter().position(|b| b.name == "old-branch").expect("old-branch present");
        assert!(new_idx < old_idx, "new-branch should come before old-branch (sorted by recency)");
    }

    #[test]
    fn test_list_branches_skips_remote_head_symref() {
        let (_dir, local, _remote) = setup_test_repo_with_remote();

        // Establish origin/HEAD as a symref (mirrors what `git clone` would
        // do for a real remote — our test scaffolding doesn't set it
        // automatically because it inits a bare repo first).
        run_git(&local, &["remote", "set-head", "origin", "--auto"])
            .expect("set origin/HEAD");

        let head = run_git(&local, &["symbolic-ref", "refs/remotes/origin/HEAD"])
            .expect("origin/HEAD exists");
        assert!(
            head.trim().starts_with("refs/remotes/origin/"),
            "origin/HEAD should be a symref, got {head:?}"
        );

        let remote_branches =
            git_list_branches(&local, true).expect("list remote branches");
        assert!(
            !remote_branches.iter().any(|b| b == "origin"),
            "remote branch list should not include phantom 'origin' entry, got {remote_branches:?}"
        );

        let detailed =
            git_list_branches_detailed(&local).expect("list detailed");
        assert!(
            !detailed.iter().any(|b| b.name == "origin"),
            "detailed branch list should not include phantom 'origin' entry, got {:?}",
            detailed.iter().map(|b| &b.name).collect::<Vec<_>>()
        );
    }

    #[test]
    fn test_git_status_staged_vs_unstaged() {
        let (_dir, repo) = setup_test_repo();
        std::fs::write(repo.join("file.txt"), "original").expect("write");
        run_git(&repo, &["add", "file.txt"]).expect("add");
        run_git(&repo, &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "add file"]).expect("commit");

        std::fs::write(repo.join("file.txt"), "modified").expect("modify");
        let status = git_status(&repo).expect("status");
        let f = status.iter().find(|s| s.path == "file.txt").expect("file in status");
        assert!(!f.is_staged, "should not be staged");
        assert!(f.is_unstaged, "should be unstaged");

        git_stage(&repo, &["file.txt".to_string()]).expect("stage");
        let status = git_status(&repo).expect("status");
        let f = status.iter().find(|s| s.path == "file.txt").expect("file in status");
        assert!(f.is_staged, "should be staged");
        assert!(!f.is_unstaged, "should not be unstaged");

        std::fs::write(repo.join("file.txt"), "modified again").expect("modify again");
        let status = git_status(&repo).expect("status");
        let f = status.iter().find(|s| s.path == "file.txt").expect("file in status");
        assert!(f.is_staged, "should be staged");
        assert!(f.is_unstaged, "should also be unstaged");
    }

    #[test]
    fn test_git_stage_unstage_commit() {
        let (_dir, repo) = setup_test_repo();
        std::fs::write(repo.join("new.txt"), "content").expect("write");
        git_stage(&repo, &["new.txt".to_string()]).expect("stage");

        let status = git_status(&repo).expect("status");
        assert!(status.iter().any(|s| s.path == "new.txt" && s.is_staged));

        git_unstage(&repo, &["new.txt".to_string()]).expect("unstage");
        let status = git_status(&repo).expect("status after unstage");
        let f = status.iter().find(|s| s.path == "new.txt").expect("file still in status");
        assert!(!f.is_staged && f.is_unstaged, "unstaged file stays untracked");

        git_stage(&repo, &["new.txt".to_string()]).expect("restage");
        git_commit(&repo, "add new file").expect("commit");
        let status = git_status(&repo).expect("status after commit");
        assert!(status.is_empty(), "should be clean after commit");

        let log = run_git(&repo, &["log", "--oneline", "-1"]).expect("log");
        assert!(log.contains("add new file"));
    }

    #[test]
    fn test_remove_worktree_preserves_main() {
        let (_dir, repo) = setup_test_repo();
        let wt_path = git_create_worktree(&repo, "temp-branch", true, None, None).expect("create worktree");
        git_remove_worktree(Path::new(&wt_path), Some("main"), true).expect("remove with main as branch arg");

        let branches = git_list_branches(&repo, false).expect("list branches");
        assert!(
            branches.iter().any(|b| b == "main" || b == "master"),
            "main/master should not be deleted"
        );
        assert!(branches.contains(&"temp-branch".to_string()), "temp-branch should remain since we tried to delete 'main' not 'temp-branch'");
    }

    fn setup_test_repo_with_remote() -> (TempDir, PathBuf, PathBuf) {
        let dir = TempDir::new().expect("create temp dir");
        let remote = dir.path().join("remote.git");
        let local = dir.path().join("local");

        run_git(dir.path(), &["init", "--bare", remote.to_str().unwrap()]).expect("init bare");

        run_git(dir.path(), &["clone", remote.to_str().unwrap(), local.to_str().unwrap()])
            .expect("clone");

        std::fs::write(local.join("init.txt"), "initial").expect("write init file");
        run_git(&local, &["add", "init.txt"]).expect("add");
        run_git(
            &local,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "initial"],
        )
        .expect("initial commit");
        run_git(&local, &["push"]).expect("initial push");

        (dir, local, remote)
    }

    #[test]
    fn test_git_discard_restores_tracked_and_deletes_untracked_files() {
        let (_dir, repo) = setup_test_repo();
        std::fs::write(repo.join("tracked.txt"), "original content").expect("write");
        run_git(&repo, &["add", "tracked.txt"]).expect("add");
        run_git(
            &repo,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "add tracked"],
        )
        .expect("commit");

        std::fs::write(repo.join("tracked.txt"), "modified content").expect("modify");
        let content = std::fs::read_to_string(repo.join("tracked.txt")).expect("read");
        assert_eq!(content, "modified content");

        git_discard_file(&repo, "tracked.txt").expect("discard");

        let content = std::fs::read_to_string(repo.join("tracked.txt")).expect("read after discard");
        assert_eq!(content, "original content");

        let file_path = repo.join("untracked.txt");
        std::fs::write(&file_path, "should be deleted").expect("write");
        assert!(file_path.exists(), "file should exist before discard");

        git_discard_file(&repo, "untracked.txt").expect("discard untracked");
        assert!(!file_path.exists(), "untracked file should be deleted after discard");
    }

    #[test]
    fn test_git_push() {
        let (_dir, local, remote) = setup_test_repo_with_remote();

        std::fs::write(local.join("pushed.txt"), "push me").expect("write");
        run_git(&local, &["add", "pushed.txt"]).expect("add");
        run_git(
            &local,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "push test"],
        )
        .expect("commit");

        git_push(&local, false).expect("push");

        let verify = _dir.path().join("verify");
        run_git(_dir.path(), &["clone", remote.to_str().unwrap(), verify.to_str().unwrap()])
            .expect("clone for verify");
        let log = run_git(&verify, &["log", "--oneline"]).expect("log");
        assert!(log.contains("push test"), "remote should have the pushed commit");
    }

    #[test]
    fn test_git_push_set_upstream() {
        let (_dir, local, _remote) = setup_test_repo_with_remote();

        run_git(&local, &["checkout", "-b", "new-feature"]).expect("create branch");
        std::fs::write(local.join("feature.txt"), "new feature").expect("write");
        run_git(&local, &["add", "feature.txt"]).expect("add");
        run_git(
            &local,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "feature commit"],
        )
        .expect("commit");

        let info = git_branch_info(&local).expect("branch info before push");
        assert!(!info.has_upstream, "new branch should have no upstream");

        git_push(&local, true).expect("push with set upstream");

        let info = git_branch_info(&local).expect("branch info after push");
        assert!(info.has_upstream, "branch should have upstream after publish");

        let remote_branches = run_git(&local, &["ls-remote", "--heads", "origin"]).expect("ls-remote");
        assert!(remote_branches.contains("new-feature"), "remote should have the branch");
    }

    #[test]
    fn test_git_pull() {
        let (_dir, local, remote) = setup_test_repo_with_remote();

        let clone2 = _dir.path().join("clone2");
        run_git(_dir.path(), &["clone", remote.to_str().unwrap(), clone2.to_str().unwrap()])
            .expect("clone2");
        std::fs::write(clone2.join("from-clone2.txt"), "clone2 content").expect("write in clone2");
        run_git(&clone2, &["add", "from-clone2.txt"]).expect("add in clone2");
        run_git(
            &clone2,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "clone2 commit"],
        )
        .expect("commit in clone2");
        run_git(&clone2, &["push"]).expect("push from clone2");

        git_pull(&local).expect("pull");

        assert!(
            local.join("from-clone2.txt").exists(),
            "pulled file should exist in local"
        );
        let log = run_git(&local, &["log", "--oneline"]).expect("log");
        assert!(log.contains("clone2 commit"), "local should have the pulled commit");
    }

    #[test]
    fn test_git_branch_info_with_upstream() {
        let (_dir, local, _remote) = setup_test_repo_with_remote();

        std::fs::write(local.join("ahead.txt"), "unpushed").expect("write");
        run_git(&local, &["add", "ahead.txt"]).expect("add");
        run_git(
            &local,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "unpushed"],
        )
        .expect("commit");

        let info = git_branch_info(&local).expect("branch info");
        assert!(info.has_upstream, "cloned repo should have upstream");
        assert_eq!(info.ahead, 1, "should be 1 commit ahead");
        assert_eq!(info.behind, 0, "should not be behind");
        assert!(info.branch.is_some(), "should have a branch name");
    }

    #[test]
    fn test_git_branch_info_no_upstream() {
        let (_dir, repo) = setup_test_repo();

        let info = git_branch_info(&repo).expect("branch info");
        assert!(!info.has_upstream, "local-only repo should have no upstream");
        assert_eq!(info.ahead, 0);
        assert_eq!(info.behind, 0);
        assert!(info.branch.is_some(), "should have a branch name");
    }

    /// Regression: branches that exist on the remote but lack
    /// `branch.<name>.{remote,merge}` config (e.g. pushed via
    /// `push.autoSetupRemote=true` or `git push origin <branch>` without
    /// `-u`) should still report `has_upstream=true`. Before the
    /// `resolve_upstream_ref` fallback was added, the UI mistakenly offered
    /// "Publish Branch" for these branches even though the user could push
    /// fine from the terminal.
    #[test]
    fn test_git_branch_info_remote_ref_without_tracking_config() {
        let (_dir, local, _remote) = setup_test_repo_with_remote();

        let info = git_branch_info(&local).expect("branch info before unset");
        assert!(info.has_upstream, "cloned branch should have upstream initially");

        let branch = run_git_permissive(&local, &["branch", "--show-current"]);
        assert!(!branch.is_empty(), "test setup: should have a current branch");

        let _ = run_git(
            &local,
            &["config", "--unset", &format!("branch.{branch}.remote")],
        );
        let _ = run_git(
            &local,
            &["config", "--unset", &format!("branch.{branch}.merge")],
        );

        // `@{upstream}` should now fail, confirming the test fixture.
        let raw = run_git_permissive(
            &local,
            &[
                "rev-parse",
                "--abbrev-ref",
                "--symbolic-full-name",
                "@{upstream}",
            ],
        );
        assert!(
            raw.is_empty(),
            "test setup: @{{upstream}} should be unset after stripping tracking config",
        );

        let info = git_branch_info(&local).expect("branch info after unset");
        assert!(
            info.has_upstream,
            "branch should be considered published via remote-tracking ref fallback"
        );
        assert_eq!(info.ahead, 0, "no new commits → 0 ahead");
        assert_eq!(info.behind, 0, "remote unchanged → 0 behind");

        std::fs::write(local.join("after-unset.txt"), "after").expect("write");
        run_git(&local, &["add", "after-unset.txt"]).expect("add");
        run_git(
            &local,
            &[
                "-c",
                "user.name=Test",
                "-c",
                "user.email=test@test.com",
                "commit",
                "-m",
                "after unset",
            ],
        )
        .expect("commit");

        let info = git_branch_info(&local).expect("branch info after commit");
        assert!(info.has_upstream, "still published via remote-tracking ref");
        assert_eq!(info.ahead, 1, "should count the new local commit as ahead");
        assert_eq!(info.behind, 0);
    }

    #[test]
    fn test_git_operations_in_worktree() {
        let (_dir, repo) = setup_test_repo();
        let wt_path_str = git_create_worktree(&repo, "wt-ops-test", true, None, None).expect("create worktree");
        let wt_path = PathBuf::from(&wt_path_str);

        std::fs::write(wt_path.join("wt-file.txt"), "worktree content").expect("write in worktree");

        let status = git_status(&wt_path).expect("status in worktree");
        assert!(
            status.iter().any(|s| s.path == "wt-file.txt" && s.is_unstaged),
            "worktree should show untracked file"
        );

        git_stage(&wt_path, &["wt-file.txt".to_string()]).expect("stage in worktree");
        let status = git_status(&wt_path).expect("status after stage");
        assert!(
            status.iter().any(|s| s.path == "wt-file.txt" && s.is_staged),
            "file should be staged in worktree"
        );

        run_git(&wt_path, &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "wt commit"])
            .expect("commit in worktree");
        let status = git_status(&wt_path).expect("status after commit");
        assert!(status.is_empty(), "worktree should be clean after commit");

        let log = run_git(&wt_path, &["log", "--format=%s", "-5"]).expect("log in worktree");
        assert!(
            log.lines().any(|message| message == "wt commit"),
            "worktree log should include our commit"
        );

        let info = git_branch_info(&wt_path).expect("branch info in worktree");
        assert_eq!(info.branch.as_deref(), Some("wt-ops-test"));

        git_remove_worktree(Path::new(&wt_path_str), Some("wt-ops-test"), true).expect("cleanup worktree");
    }

    #[test]
    fn test_worktree_name_uses_main_repo_not_worktree_dir() {
        let (_dir, repo) = setup_test_repo();

        let wt1_path = git_create_worktree(&repo, "wt-first", true, None, None)
            .expect("create first worktree");
        let wt1 = PathBuf::from(&wt1_path);
        assert!(wt1.exists(), "first worktree should exist");

        let wt2_path = git_create_worktree(&wt1, "wt-second", true, None, None)
            .expect("create second worktree from inside first");
        let wt2 = PathBuf::from(&wt2_path);
        assert!(wt2.exists(), "second worktree should exist");

        let wt1_parent = PathBuf::from(&wt1_path).parent().unwrap().file_name().unwrap().to_string_lossy().to_string();
        let wt2_parent = PathBuf::from(&wt2_path).parent().unwrap().file_name().unwrap().to_string_lossy().to_string();

        assert_eq!(
            wt1_parent, wt2_parent,
            "both worktrees should be under the same project directory, \
             but wt1 is under '{}' and wt2 is under '{}'. \
             wt1_path={}, wt2_path={}",
            wt1_parent, wt2_parent, wt1_path, wt2_path,
        );

        let repo_folder = repo.file_name().unwrap().to_string_lossy().to_string();
        assert_eq!(
            wt2_parent, repo_folder,
            "worktree should be under repo name '{}', not '{}'",
            repo_folder, wt2_parent,
        );

        git_remove_worktree(Path::new(&wt2_path), Some("wt-second"), true).expect("cleanup wt2");
        git_remove_worktree(Path::new(&wt1_path), Some("wt-first"), true).expect("cleanup wt1");
    }

    #[test]
    fn test_worktree_branch_with_slashes_sanitized() {
        let (_dir, repo) = setup_test_repo();
        let wt_path = git_create_worktree(&repo, "feature/deep/nested", true, None, None)
            .expect("create worktree for branch with slashes");

        let dir_name = PathBuf::from(&wt_path)
            .file_name()
            .unwrap()
            .to_string_lossy()
            .to_string();
        assert_eq!(dir_name, "feature-deep-nested", "slashes should be replaced with hyphens");
        assert!(PathBuf::from(&wt_path).exists(), "worktree should exist");

        git_remove_worktree(Path::new(&wt_path), Some("feature/deep/nested"), true).expect("cleanup");
    }

    #[test]
    fn test_worktree_empty_repo_does_not_crash() {
        let dir = TempDir::new().expect("create temp dir");
        let path = dir.path().to_path_buf();
        run_git(&path, &["init"]).expect("git init");

        let result = git_create_worktree(&path, "new-branch", true, None, None);
        if let Ok(wt_path) = &result {
            let _ = std::fs::remove_dir_all(wt_path);
        }
    }

    #[test]
    fn test_close_workspace_keeps_branch() {
        let (_dir, repo) = setup_test_repo();
        let wt_path = git_create_worktree(&repo, "test-keep-me", true, None, None)
            .expect("create worktree");

        let branches_before = git_list_branches(&repo, false).expect("list before");
        assert!(branches_before.contains(&"test-keep-me".to_string()), "branch should exist before close");

        git_remove_worktree(Path::new(&wt_path), None, true).expect("remove without branch");

        let branches_after = git_list_branches(&repo, false).expect("list after");
        assert!(branches_after.contains(&"test-keep-me".to_string()), "branch should still exist after close");

        let _ = run_git(&repo, &["branch", "-D", "test-keep-me"]);
    }

    #[test]
    fn test_remove_worktree_clean_no_force() {
        let (_dir, repo) = setup_test_repo();
        let wt_path = git_create_worktree(&repo, "clean-wt", true, None, None).expect("create worktree");

        git_remove_worktree(Path::new(&wt_path), Some("clean-wt"), false).expect("should succeed on clean worktree");
        assert!(!PathBuf::from(&wt_path).exists(), "worktree dir should be gone");
    }

    #[test]
    fn test_remove_worktree_blocks_dirty() {
        let (_dir, repo) = setup_test_repo();
        let wt_path = git_create_worktree(&repo, "dirty-wt", true, None, None).expect("create worktree");

        std::fs::write(PathBuf::from(&wt_path).join("dirty.txt"), "unsaved work").expect("write");

        let result = git_remove_worktree(Path::new(&wt_path), None, false);
        assert!(result.is_err(), "should block removal of dirty worktree");
        let err = result.unwrap_err();
        assert!(err.contains("uncommitted change"), "error should mention uncommitted changes: {err}");
        assert!(PathBuf::from(&wt_path).exists(), "worktree should still exist");

        git_remove_worktree(Path::new(&wt_path), Some("dirty-wt"), true).expect("force should succeed");
        assert!(!PathBuf::from(&wt_path).exists(), "worktree dir should be gone");
    }

    #[test]
    fn test_remove_worktree_no_upstream_allowed() {
        let (_dir, repo) = setup_test_repo();
        let wt_path = git_create_worktree(&repo, "no-upstream-wt", true, None, None).expect("create worktree");

        run_git(Path::new(&wt_path), &["-c", "user.name=Test", "-c", "user.email=test@test.com",
            "commit", "--allow-empty", "-m", "local commit"]).expect("commit");

        git_remove_worktree(Path::new(&wt_path), Some("no-upstream-wt"), false).expect("should succeed without upstream");
        assert!(!PathBuf::from(&wt_path).exists(), "worktree dir should be gone");
    }

    /// Under `CommitLoss::Refuse` a branch holding the only copy of a commit
    /// (no upstream, never pushed, not merged) is refused by the pre-flight
    /// and kept by the removal, and so is a detached HEAD's commit. One whose
    /// commits a remote-tracking branch or the default branch holds is
    /// deleted, and `Allow` deletes as before.
    #[test]
    fn refused_commit_loss_keeps_the_only_copy_of_a_commit() {
        let (dir, local, _remote) = setup_test_repo_with_remote();
        let commit = |path: &Path| {
            run_git(path, &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "--allow-empty", "-m", "work"])
                .expect("commit");
        };
        let add = |branch: &str| {
            let path = dir.path().join(branch);
            run_git(&local, &["worktree", "add", "-b", branch, path.to_str().unwrap()]).expect("worktree add");
            path
        };
        let exists = |branch: &str| {
            run_git(&local, &["rev-parse", "--verify", "--quiet", &format!("refs/heads/{branch}")]).is_ok()
        };

        let fresh = add("fresh");
        ensure_commits_kept(&fresh, Some("fresh")).expect("nothing to lose");

        let unpushed = add("unpushed");
        commit(&unpushed);
        ensure_worktree_removable(&unpushed).expect("the premise: no upstream, so the unpushed check passes");
        ensure_commits_kept(&unpushed, None).expect("kept with its branch, the checkout may go");
        let error = ensure_commits_kept(&unpushed, Some("unpushed")).unwrap_err();
        assert!(error.contains("'unpushed' has 1 commit(s)"), "{error}");
        let kept = remove_worktree(&unpushed, Some("unpushed"), CommitLoss::Refuse, true).expect("remove");
        assert!(matches!(&kept, Some(Kept::Branch(why)) if why.contains("'unpushed' has 1 commit(s)")), "{kept:?}");
        assert!(!unpushed.exists(), "the checkout goes");
        assert!(exists("unpushed"), "the only copy of the commit stays");

        let based = add("based");
        run_git(&based, &["reset", "--hard", "unpushed"]).expect("reset");
        let error = ensure_commits_kept(&based, Some("based")).unwrap_err();
        assert!(error.contains("'based' has 1 commit(s)"), "{error}");
        run_git(&based, &["checkout", "--detach"]).expect("detach");
        ensure_commits_kept(&based, None).expect("the branch unpushed holds HEAD");

        // A commit made on a detached HEAD: no branch holds it, and an
        // upstream check cannot see it.
        commit(&based);
        ensure_worktree_removable(&based).expect("the premise: a detached HEAD has no upstream");
        let error = ensure_commits_kept(&based, None).unwrap_err();
        assert!(error.contains("detached HEAD has 1 commit(s)"), "{error}");
        run_git(&local, &["tag", "kept", &run_git(&based, &["rev-parse", "HEAD"]).unwrap()]).expect("tag");
        ensure_commits_kept(&based, None).expect("a tag holds it");

        // Pushed without setting an upstream: origin/pushed holds it.
        let pushed = add("pushed");
        commit(&pushed);
        run_git(&pushed, &["push", "origin", "pushed"]).expect("push");
        ensure_commits_kept(&pushed, Some("pushed")).expect("a remote-tracking branch holds it");
        assert_eq!(remove_worktree(&pushed, Some("pushed"), CommitLoss::Refuse, true).expect("remove"), None);
        assert!(!exists("pushed"));

        let merged = add("merged");
        commit(&merged);
        run_git(&local, &["merge", "--ff-only", "merged"]).expect("merge");
        ensure_commits_kept(&merged, Some("merged")).expect("the default branch holds it");
        assert_eq!(remove_worktree(&merged, Some("merged"), CommitLoss::Refuse, true).expect("remove"), None);
        assert!(!exists("merged"));

        let forced = add("forced");
        commit(&forced);
        assert_eq!(remove_worktree(&forced, Some("forced"), CommitLoss::Allow, true).expect("remove"), None);
        assert!(!exists("forced"), "allowed, the only copy goes, as before");
    }

    #[test]
    fn refused_commit_loss_keeps_a_checkout_whose_detached_head_holds_the_only_copy() {
        let (dir, local, _remote) = setup_test_repo_with_remote();
        let detached_commit = |branch: &str| {
            let path = dir.path().join(branch);
            run_git(&local, &["worktree", "add", "-b", branch, path.to_str().unwrap()]).expect("worktree add");
            run_git(&path, &["checkout", "--detach"]).expect("detach");
            ensure_commits_kept(&path, Some(branch)).expect("the premise: the pre-flight passes");
            run_git(&path, &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "--allow-empty", "-m", "late"])
                .expect("commit");
            path
        };

        let late = detached_commit("late");
        let only = run_git(&late, &["rev-parse", "HEAD"]).expect("HEAD");
        let kept = remove_worktree(&late, Some("late"), CommitLoss::Refuse, true).expect("remove");
        assert!(
            matches!(&kept, Some(Kept::Checkout(why)) if why.contains("and branch 'late'") && why.contains("detached HEAD has 1 commit(s)")),
            "{kept:?}"
        );
        assert_eq!(run_git(&late, &["rev-parse", "HEAD"]).expect("HEAD"), only, "the checkout keeps the commit");
        run_git(&local, &["rev-parse", "--verify", "--quiet", "refs/heads/late"]).expect("the branch stays");

        let forced = detached_commit("forced");
        assert_eq!(remove_worktree(&forced, Some("forced"), CommitLoss::Allow, true).expect("remove"), None);
        assert!(!forced.exists(), "allowed, the checkout goes as before");
    }

    fn git_config(repo: &Path) {
        let _ = run_git(repo, &["config", "user.name", "Test"]);
        let _ = run_git(repo, &["config", "user.email", "test@test.com"]);
    }

    fn main_branch(repo: &Path) -> &'static str {
        if run_git(repo, &["rev-parse", "--verify", "main"]).is_ok() { "main" } else { "master" }
    }

    #[test]
    fn base_branch_diff_refuses_option_like_branch_names() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        let head = run_git(&repo, &["rev-parse", "HEAD"]).unwrap();
        run_git(&repo, &["update-ref", "refs/heads/--no-commit", &head]).unwrap();
        let error = git_diff_base_branch(&repo, "--no-commit").map(drop).expect_err("git_diff_base_branch");
        assert!(error.starts_with("invalid_input:"), "git_diff_base_branch: {error}");
    }

    #[test]
    fn test_git_fetch_pulls_remote_refs() {
        let (_dir, local, remote) = setup_test_repo_with_remote();

        let clone2 = _dir.path().join("clone2");
        run_git(
            _dir.path(),
            &["clone", remote.to_str().unwrap(), clone2.to_str().unwrap()],
        )
        .expect("clone2");
        std::fs::write(clone2.join("fetched.txt"), "fetch me").expect("write in clone2");
        run_git(&clone2, &["add", "fetched.txt"]).expect("add");
        run_git(
            &clone2,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "fetch target"],
        )
        .expect("commit in clone2");
        run_git(&clone2, &["push"]).expect("push from clone2");

        git_fetch(&local).expect("fetch");
        assert!(
            !local.join("fetched.txt").exists(),
            "fetch should not update working tree"
        );

        let info = git_branch_info(&local).expect("branch info after fetch");
        assert!(info.behind > 0, "should be behind after fetch: behind={}", info.behind);
    }

    #[test]
    fn test_git_fetch_no_remote_is_noop() {
        let (_dir, repo) = setup_test_repo();
        let result = git_fetch(&repo);
        assert!(result.is_ok(), "fetch on repo with no remote should succeed as no-op");
    }

    #[test]
    fn test_git_stash_push_include_untracked() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);

        std::fs::write(repo.join("untracked.txt"), "new file").unwrap();

        std::fs::write(repo.join("init.txt"), "tracked").unwrap();
        run_git(&repo, &["add", "init.txt"]).unwrap();
        run_git(&repo, &["commit", "-m", "add init"]).unwrap();
        std::fs::write(repo.join("init.txt"), "changed").unwrap();

        git_stash_push(&repo, false).expect("stash without untracked");
        assert!(
            repo.join("untracked.txt").exists(),
            "untracked file should still exist after stash without --include-untracked"
        );

        std::fs::write(repo.join("init.txt"), "changed again").unwrap();
        std::fs::write(repo.join("new_untracked.txt"), "also new").unwrap();

        git_stash_push(&repo, true).expect("stash with untracked");
        assert!(
            !repo.join("new_untracked.txt").exists(),
            "untracked file should be gone after stash --include-untracked"
        );
    }

    #[test]
    fn test_git_stash_pop_restores_changes() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);

        std::fs::write(repo.join("file.txt"), "original").unwrap();
        run_git(&repo, &["add", "file.txt"]).unwrap();
        run_git(&repo, &["commit", "-m", "add file"]).unwrap();
        std::fs::write(repo.join("file.txt"), "stashed content").unwrap();

        git_stash_push(&repo, false).expect("stash");
        assert!(git_status(&repo).unwrap().is_empty(), "working tree should be clean after stash");
        assert_eq!(
            std::fs::read_to_string(repo.join("file.txt")).unwrap(),
            "original",
            "should be clean after stash"
        );

        git_stash_pop(&repo).expect("stash pop");
        let content = std::fs::read_to_string(repo.join("file.txt")).unwrap();
        assert_eq!(content, "stashed content", "pop should restore stashed changes");
    }

    #[test]
    fn test_git_stash_on_clean_tree_is_noop_and_empty_pop_errors() {
        let (_dir, repo) = setup_test_repo();
        assert!(git_stash_push(&repo, false).is_ok(), "stash with nothing to stash should succeed as no-op");
        let result = git_stash_pop(&repo);
        assert!(result.is_err(), "pop with empty stash should error");
    }

    fn porcelain(repo: &Path) -> String {
        run_git_permissive(repo, &["status", "--porcelain"])
    }

    #[test]
    fn checkpoint_sanitize_ref_component() {
        assert_eq!(sanitize_ref_component("chat-pane-3-17000"), "chat-pane-3-17000");
        assert_eq!(sanitize_ref_component("a b@{c..d}.lock"), "a-b--c--d--lock");
        assert_eq!(sanitize_ref_component("???"), "checkpoint");
        assert_eq!(sanitize_ref_component(""), "checkpoint");
        let long = "x".repeat(300);
        assert_eq!(sanitize_ref_component(&long).len(), 100);
    }

    #[test]
    fn checkpoint_create_skips_non_repo_and_unborn_head() {
        let dir = TempDir::new().unwrap();
        let result =
            git_checkpoint_create(dir.path(), "refs/codemux/checkpoints/t", "msg").unwrap();
        assert!(result.is_none(), "non-repo should skip");

        let unborn = TempDir::new().unwrap();
        run_git(unborn.path(), &["init"]).unwrap();
        let result =
            git_checkpoint_create(unborn.path(), "refs/codemux/checkpoints/t", "msg").unwrap();
        assert!(result.is_none(), "unborn HEAD should skip");
    }

    #[test]
    fn checkpoint_create_does_not_disturb_index_worktree_or_stash() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);

        std::fs::write(repo.join("staged.txt"), "v1").unwrap();
        std::fs::write(repo.join("unstaged.txt"), "v1").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "base"]).unwrap();
        std::fs::write(repo.join("staged.txt"), "v2-staged").unwrap();
        run_git(&repo, &["add", "staged.txt"]).unwrap();
        std::fs::write(repo.join("unstaged.txt"), "v2-unstaged").unwrap();
        std::fs::write(repo.join("untracked.txt"), "new").unwrap();

        let before = porcelain(&repo);
        assert!(before.contains("M  staged.txt"), "precondition: staged change");
        assert!(before.contains(" M unstaged.txt"), "precondition: unstaged change");
        assert!(before.contains("?? untracked.txt"), "precondition: untracked file");

        let ref_name = "refs/codemux/checkpoints/thread-1";
        let cp = git_checkpoint_create(&repo, ref_name, "test checkpoint")
            .unwrap()
            .expect("checkpoint should be created");

        assert_eq!(porcelain(&repo), before, "status must be undisturbed");
        let stash = run_git_permissive(&repo, &["stash", "list"]);
        assert!(stash.is_empty(), "stash list must stay empty, got: {stash}");

        for (file, expect) in [
            ("staged.txt", "v2-staged"),
            ("unstaged.txt", "v2-unstaged"),
            ("untracked.txt", "new"),
        ] {
            let content = run_git(
                &repo,
                &["show", &format!("{}:{file}", cp.snapshot_commit)],
            )
            .unwrap();
            assert_eq!(content, expect, "snapshot content for {file}");
        }

        let resolved = run_git(&repo, &["rev-parse", ref_name]).unwrap();
        assert_eq!(resolved, cp.snapshot_commit);
        let parent = run_git(&repo, &["rev-parse", &format!("{}^", cp.snapshot_commit)]).unwrap();
        assert_eq!(parent, cp.head_commit);
        let current_branch = run_git(&repo, &["branch", "--show-current"]).unwrap();
        assert_eq!(cp.branch.as_deref(), Some(current_branch.as_str()), "branch recorded");
    }

    fn sleep_past_second_boundary() {
        let now = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .expect("clock after epoch");
        std::thread::sleep(
            std::time::Duration::from_nanos(1_000_000_000 - u64::from(now.subsec_nanos()))
                + std::time::Duration::from_millis(20),
        );
    }

    #[test]
    fn checkpoint_captures_a_same_second_same_size_rewrite() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);

        sleep_past_second_boundary();
        std::fs::write(repo.join("code.txt"), "v1").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "base"]).unwrap();
        std::fs::write(repo.join("code.txt"), "v2").unwrap();
        sleep_past_second_boundary();

        let cp = git_checkpoint_create(&repo, "refs/codemux/checkpoints/racy", "msg")
            .unwrap()
            .expect("checkpoint should be created");
        let content = run_git(
            &repo,
            &["show", &format!("{}:code.txt", cp.snapshot_commit)],
        )
        .unwrap();
        assert_eq!(content, "v2", "checkpoint must capture the rewritten bytes");
    }

    #[test]
    fn checkpoint_restore_round_trip_undoes_a_simulated_run() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        run_git(&repo, &["checkout", "-B", "main"]).unwrap();

        std::fs::write(repo.join(".gitignore"), "ignored.txt\n").unwrap();
        std::fs::write(repo.join("code.txt"), "original").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "base"]).unwrap();
        std::fs::write(repo.join("code.txt"), "user-edit").unwrap();
        std::fs::write(repo.join("notes.txt"), "user-notes").unwrap();
        std::fs::write(repo.join("ignored.txt"), "local-junk").unwrap();

        let cp = git_checkpoint_create(
            &repo,
            "refs/codemux/checkpoints/run-1",
            "run checkpoint",
        )
        .unwrap()
        .expect("checkpoint created");

        std::fs::write(repo.join("code.txt"), "agent-rewrite").unwrap();
        std::fs::remove_file(repo.join("notes.txt")).unwrap();
        std::fs::write(repo.join("agent-new.txt"), "agent artifact").unwrap();
        run_git(&repo, &["add", "-A"]).unwrap();
        run_git(&repo, &["commit", "-m", "agent commit"]).unwrap();
        let agent_head = run_git(&repo, &["rev-parse", "HEAD"]).unwrap();
        std::fs::write(repo.join("agent-new2.txt"), "uncommitted artifact").unwrap();

        git_checkpoint_restore(
            &repo,
            &cp.snapshot_commit,
            &cp.head_commit,
            cp.branch.as_deref(),
            "refs/codemux/pre-restore/run-1",
        )
        .expect("restore should succeed");

        assert_eq!(run_git(&repo, &["rev-parse", "HEAD"]).unwrap(), cp.head_commit);
        assert_eq!(
            run_git(&repo, &["branch", "--show-current"]).unwrap(),
            "main"
        );
        assert_eq!(
            std::fs::read_to_string(repo.join("code.txt")).unwrap(),
            "user-edit"
        );
        assert_eq!(
            std::fs::read_to_string(repo.join("notes.txt")).unwrap(),
            "user-notes"
        );
        assert!(!repo.join("agent-new.txt").exists(), "committed artifact removed");
        assert!(!repo.join("agent-new2.txt").exists(), "uncommitted artifact removed");
        assert_eq!(
            std::fs::read_to_string(repo.join("ignored.txt")).unwrap(),
            "local-junk",
            "ignored file spared by clean"
        );
        let status = porcelain(&repo);
        assert!(status.contains(" M code.txt"), "edit unstaged, got: {status}");
        assert!(status.contains("?? notes.txt"), "untracked again, got: {status}");
        let safety = run_git(&repo, &["rev-parse", "refs/codemux/pre-restore/run-1"]).unwrap();
        let safety_parent = run_git(&repo, &["rev-parse", &format!("{safety}^")]).unwrap();
        assert_eq!(safety_parent, agent_head, "safety snapshot parents the run's last commit");
    }

    #[test]
    fn checkpoint_restore_with_existing_safety_does_not_resnapshot() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        run_git(&repo, &["checkout", "-B", "main"]).unwrap();
        std::fs::write(repo.join("code.txt"), "base").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "base"]).unwrap();

        std::fs::write(repo.join("code.txt"), "checkpoint").unwrap();
        let checkpoint = git_checkpoint_create(
            &repo,
            "refs/codemux/turn-checkpoints/t/1",
            "turn checkpoint",
        )
        .unwrap()
        .unwrap();

        std::fs::write(repo.join("code.txt"), "safety").unwrap();
        let safety_ref = "refs/codemux/pre-restore/t";
        let safety = git_checkpoint_create(&repo, safety_ref, "safety")
            .unwrap()
            .unwrap();
        std::fs::write(repo.join("code.txt"), "changed after safety").unwrap();

        git_checkpoint_restore_with_existing_safety(
            &repo,
            &checkpoint.snapshot_commit,
            &checkpoint.head_commit,
            checkpoint.branch.as_deref(),
        )
        .unwrap();

        assert_eq!(
            run_git(&repo, &["rev-parse", safety_ref]).unwrap(),
            safety.snapshot_commit,
            "the caller's verified safety ref must not be overwritten"
        );
        assert_eq!(
            std::fs::read_to_string(repo.join("code.txt")).unwrap(),
            "checkpoint"
        );
    }

    #[test]
    fn checkpoint_restore_refuses_branch_mismatch() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        run_git(&repo, &["checkout", "-B", "main"]).unwrap();
        std::fs::write(repo.join("f.txt"), "x").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "base"]).unwrap();

        let cp = git_checkpoint_create(&repo, "refs/codemux/checkpoints/t", "cp")
            .unwrap()
            .unwrap();

        run_git(&repo, &["checkout", "-b", "other"]).unwrap();
        let err = git_checkpoint_restore(
            &repo,
            &cp.snapshot_commit,
            &cp.head_commit,
            cp.branch.as_deref(),
            "refs/codemux/pre-restore/t",
        )
        .expect_err("restore on the wrong branch must refuse");
        assert!(err.contains("on branch 'other'"), "got: {err}");
        assert!(err.contains("'main'"), "got: {err}");
    }

    #[test]
    fn checkpoint_restore_refuses_missing_snapshot() {
        let (_dir, repo) = setup_test_repo();
        let head = run_git(&repo, &["rev-parse", "HEAD"]).unwrap();
        let bogus = "0123456789abcdef0123456789abcdef01234567";
        let err = git_checkpoint_restore(
            &repo,
            bogus,
            &head,
            None,
            "refs/codemux/pre-restore/t",
        )
        .expect_err("missing snapshot must refuse");
        assert!(err.contains("no longer exists"), "got: {err}");
    }

    #[test]
    fn checkpoint_round_trip_works_in_a_linked_worktree() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        std::fs::write(repo.join("base.txt"), "base").unwrap();
        run_git(&repo, &["add", "."]).unwrap();
        run_git(&repo, &["commit", "-m", "base"]).unwrap();

        let wt_path = git_create_worktree(&repo, "cp-branch", true, None, None)
            .expect("create worktree");
        let wt = PathBuf::from(&wt_path);

        std::fs::write(wt.join("base.txt"), "wt-edit").unwrap();
        std::fs::write(wt.join("wt-untracked.txt"), "wt-new").unwrap();

        let cp = git_checkpoint_create(&wt, "refs/codemux/checkpoints/wt-1", "wt cp")
            .unwrap()
            .expect("worktree is snapshottable");
        assert_eq!(cp.branch.as_deref(), Some("cp-branch"));
        assert_eq!(
            run_git(&repo, &["rev-parse", "refs/codemux/checkpoints/wt-1"]).unwrap(),
            cp.snapshot_commit
        );

        std::fs::write(wt.join("base.txt"), "agent").unwrap();
        std::fs::write(wt.join("agent.txt"), "artifact").unwrap();

        git_checkpoint_restore(
            &wt,
            &cp.snapshot_commit,
            &cp.head_commit,
            cp.branch.as_deref(),
            "refs/codemux/pre-restore/wt-1",
        )
        .expect("restore in worktree");

        assert_eq!(
            std::fs::read_to_string(wt.join("base.txt")).unwrap(),
            "wt-edit"
        );
        assert_eq!(
            std::fs::read_to_string(wt.join("wt-untracked.txt")).unwrap(),
            "wt-new"
        );
        assert!(!wt.join("agent.txt").exists());
        assert_eq!(
            std::fs::read_to_string(repo.join("base.txt")).unwrap(),
            "base"
        );
        let main_status = run_git_permissive(&repo, &["status", "--porcelain"]);
        assert!(main_status.is_empty(), "main checkout stays clean: {main_status}");

        let _ = git_remove_worktree(&wt, Some("cp-branch"), true);
    }

    #[test]
    fn checkpoint_prune_keeps_newest() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        for (i, date) in [(1, "2024-01-01T00:00:00"), (2, "2024-01-02T00:00:00"), (3, "2024-01-03T00:00:00")] {
            std::fs::write(repo.join(format!("f{i}.txt")), format!("v{i}")).unwrap();
            let tree_msg = format!("cp {i}");
            let head = run_git(&repo, &["rev-parse", "HEAD"]).unwrap();
            let tmp_index = std::env::temp_dir().join(format!(
                "codemux-prune-test-index-{}-{i}",
                std::process::id()
            ));
            run_git_with_index(&repo, &tmp_index, &["read-tree", "HEAD"]).unwrap();
            run_git_with_index(&repo, &tmp_index, &["add", "-A"]).unwrap();
            let tree = run_git_with_index(&repo, &tmp_index, &["write-tree"]).unwrap();
            let _ = std::fs::remove_file(&tmp_index);
            let output = Command::new("git")
                .args([
                    "-c", "user.name=Test", "-c", "user.email=t@t.t",
                    "commit-tree", &tree, "-p", &head, "-m", &tree_msg,
                ])
                .env("GIT_COMMITTER_DATE", date)
                .current_dir(&repo)
                .output()
                .unwrap();
            assert!(output.status.success());
            let commit = String::from_utf8_lossy(&output.stdout).trim().to_string();
            run_git(
                &repo,
                &["update-ref", &format!("refs/codemux/checkpoints/t{i}"), &commit],
            )
            .unwrap();
        }

        let pruned = git_checkpoint_prune(&repo, CHECKPOINT_REF_PREFIX, 2).unwrap();
        assert_eq!(pruned, vec!["refs/codemux/checkpoints/t1".to_string()]);
        let remaining = run_git(
            &repo,
            &["for-each-ref", "--format=%(refname)", CHECKPOINT_REF_PREFIX],
        )
        .unwrap();
        assert!(remaining.contains("t2") && remaining.contains("t3"));
        assert!(!remaining.contains("t1"));

        let pruned = git_checkpoint_prune(&repo, CHECKPOINT_REF_PREFIX, 20).unwrap();
        assert!(pruned.is_empty());
    }

    #[test]
    fn test_ensure_git_exclude_appends_once() {
        let dir = tempfile::tempdir().unwrap();
        let git_info = dir.path().join(".git").join("info");
        std::fs::create_dir_all(&git_info).unwrap();
        std::fs::write(git_info.join("exclude"), "*.log\n").unwrap();

        ensure_git_exclude(dir.path(), ".codemux");
        ensure_git_exclude(dir.path(), ".codemux");

        let content = std::fs::read_to_string(git_info.join("exclude")).unwrap();
        assert!(content.contains("*.log"));
        assert_eq!(content.matches(".codemux").count(), 1);
    }

    #[test]
    fn test_ensure_git_exclude_creates_info_dir_but_never_a_git_dir() {
        let no_git = tempfile::tempdir().unwrap();
        ensure_git_exclude(no_git.path(), ".codemux");
        assert!(!no_git.path().join(".git").exists());

        let dir = tempfile::tempdir().unwrap();
        std::fs::create_dir_all(dir.path().join(".git")).unwrap();
        ensure_git_exclude(dir.path(), ".codemux");
        let content =
            std::fs::read_to_string(dir.path().join(".git/info/exclude")).unwrap();
        assert!(content.contains(".codemux"));
    }

    #[test]
    fn test_ensure_git_exclude_worktree() {
        let main_repo = tempfile::tempdir().unwrap();
        let worktree = tempfile::tempdir().unwrap();

        let main_git = main_repo.path().join(".git");
        let wt_gitdir = main_git.join("worktrees").join("feat");
        std::fs::create_dir_all(&wt_gitdir).unwrap();
        std::fs::create_dir_all(main_git.join("info")).unwrap();

        std::fs::write(
            worktree.path().join(".git"),
            format!("gitdir: {}", wt_gitdir.display()),
        )
        .unwrap();

        ensure_git_exclude(worktree.path(), ".codemux");

        let content =
            std::fs::read_to_string(main_git.join("info/exclude")).unwrap();
        assert!(content.contains(".codemux"));
    }

    #[test]
    fn test_find_remote_ref_resolves_pushed_branches_only() {
        let (_dir, local, _remote) = setup_test_repo_with_remote();
        run_git(&local, &["branch", "local-only"]).expect("create branch");
        assert!(find_remote_ref(&local, "local-only").is_none());

        run_git(&local, &["branch", "feature/auth/oauth"]).expect("create branch");
        run_git(&local, &["push", "-u", "origin", "feature/auth/oauth"]).expect("push");
        assert_eq!(find_remote_ref(&local, "feature/auth/oauth"), Some("origin/feature/auth/oauth".to_string()));

        assert_eq!(find_remote_ref(&local, "origin/some-branch"), Some("origin/some-branch".to_string()));
    }

    #[test]
    fn test_worktree_new_branch_uses_remote_base() {
        let (_dir, local, _remote) = setup_test_repo_with_remote();

        run_git(&local, &["checkout", "-b", "dev-base"]).expect("create base");
        std::fs::write(local.join("base.txt"), "base content").expect("write");
        run_git(&local, &["add", "base.txt"]).expect("add");
        run_git(
            &local,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "base"],
        ).expect("commit");
        run_git(&local, &["push", "-u", "origin", "dev-base"]).expect("push");

        let _ = run_git(&local, &["checkout", "master"])
            .or_else(|_| run_git(&local, &["checkout", "main"]));

        let wt = git_create_worktree(&local, "from-dev", true, Some("dev-base"), None)
            .expect("create worktree");
        assert!(PathBuf::from(&wt).join("base.txt").exists(), "should inherit from remote base");
        git_remove_worktree(Path::new(&wt), Some("from-dev"), true).expect("cleanup");
    }

    #[test]
    fn test_worktree_open_existing_prefers_remote_ref() {
        let (_dir, local, remote) = setup_test_repo_with_remote();

        run_git(&local, &["checkout", "-b", "stale-branch"]).expect("create branch");
        std::fs::write(local.join("v1.txt"), "v1").expect("write v1");
        run_git(&local, &["add", "v1.txt"]).expect("add");
        run_git(
            &local,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "v1"],
        ).expect("commit v1");
        run_git(&local, &["push", "-u", "origin", "stale-branch"]).expect("push");

        let tmp = TempDir::new().expect("tmp");
        let clone2 = tmp.path().join("clone2");
        run_git(
            tmp.path(),
            &["clone", remote.to_str().unwrap(), clone2.to_str().unwrap()],
        ).expect("clone2");
        run_git(&clone2, &["checkout", "stale-branch"]).expect("checkout");
        std::fs::write(clone2.join("v2.txt"), "v2").expect("write v2");
        run_git(&clone2, &["add", "v2.txt"]).expect("add");
        run_git(
            &clone2,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "v2"],
        ).expect("commit v2");
        run_git(&clone2, &["push"]).expect("push v2");

        run_git(&local, &["fetch"]).expect("fetch");
        let _ = run_git(&local, &["checkout", "master"])
            .or_else(|_| run_git(&local, &["checkout", "main"]));

        let wt = git_create_worktree(&local, "stale-branch", false, None, None)
            .expect("create worktree");
        assert!(
            PathBuf::from(&wt).join("v2.txt").exists(),
            "worktree should have remote's v2.txt, not stale local"
        );
        git_remove_worktree(Path::new(&wt), Some("stale-branch"), true).expect("cleanup");
    }

    #[test]
    fn test_worktree_open_existing_preserves_local_ahead_commits() {
        assert_worktree_open_preserves_local_commits(false);
    }

    #[test]
    fn test_worktree_open_existing_preserves_local_diverged_commits() {
        assert_worktree_open_preserves_local_commits(true);
    }

    fn assert_worktree_open_preserves_local_commits(diverged: bool) {
        let (_dir, repo) = setup_test_repo();
        let branch = if diverged { "local-diverged" } else { "local-ahead" };
        let base = run_git(&repo, &["rev-parse", "HEAD"]).unwrap();
        run_git(&repo, &["checkout", "-b", branch]).unwrap();
        std::fs::write(repo.join("local.txt"), "unpushed work").unwrap();
        run_git(&repo, &["add", "local.txt"]).unwrap();
        run_git(
            &repo,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "local work"],
        ).unwrap();
        let local_tip = run_git(&repo, &["rev-parse", "HEAD"]).unwrap();

        run_git(&repo, &["checkout", "--detach", &base]).unwrap();
        if diverged {
            run_git(
                &repo,
                &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "--allow-empty", "-m", "remote work"],
            ).unwrap();
        }
        run_git(&repo, &["update-ref", &format!("refs/remotes/origin/{branch}"), "HEAD"]).unwrap();
        if !diverged {
            run_git(&repo, &["checkout", branch]).unwrap();
        }

        let wt = git_create_worktree(&repo, branch, false, None, None).unwrap();
        let checked_out_tip = run_git(Path::new(&wt), &["rev-parse", "HEAD"]).unwrap();
        let branch_tip = run_git(&repo, &["rev-parse", &format!("refs/heads/{branch}")]).unwrap();
        git_remove_worktree(Path::new(&wt), None, true).unwrap();

        assert_eq!(checked_out_tip, local_tip, "worktree must retain unpushed commits");
        assert_eq!(branch_tip, local_tip, "opening a worktree must not discard local history");
    }

    #[test]
    fn test_worktree_open_existing_remote_only_creates_local_branch() {
        let (_dir, repo) = setup_test_repo();
        run_git(&repo, &["update-ref", "refs/remotes/origin/remote-only", "HEAD"]).unwrap();
        let expected_tip = run_git(&repo, &["rev-parse", "HEAD"]).unwrap();

        let wt = git_create_worktree(&repo, "remote-only", false, None, None).unwrap();
        let tip = run_git(Path::new(&wt), &["rev-parse", "HEAD"]).unwrap();
        let branch = current_branch(Path::new(&wt));
        git_remove_worktree(Path::new(&wt), Some("remote-only"), true).unwrap();

        assert_eq!(tip, expected_tip);
        assert_eq!(branch.as_deref(), Some("remote-only"));
    }

    #[test]
    fn test_worktree_pr_number_fetches_fork_branch() {
        let (_dir, local, remote) = setup_test_repo_with_remote();

        let staging = _dir.path().join("staging");
        run_git(_dir.path(), &["clone", remote.to_str().unwrap(), staging.to_str().unwrap()])
            .expect("clone staging");
        std::fs::write(staging.join("pr-file.txt"), "from fork").expect("write");
        run_git(&staging, &["add", "pr-file.txt"]).expect("add");
        run_git(
            &staging,
            &["-c", "user.name=Test", "-c", "user.email=test@test.com", "commit", "-m", "fork PR"],
        ).expect("commit");
        run_git(&staging, &["push", "origin", "HEAD:refs/pull/42/head"]).expect("push PR ref");

        assert!(find_remote_ref(&local, "fork-branch").is_none());

        let _ = run_git(&local, &["checkout", "master"])
            .or_else(|_| run_git(&local, &["checkout", "main"]));
        let result = git_create_worktree(&local, "fork-branch", false, None, None);
        assert!(result.is_err(), "should fail without pr_number for unfetched branch");

        let wt = git_create_worktree(&local, "fork-branch", false, None, Some(42))
            .expect("create worktree with pr_number");
        assert!(
            PathBuf::from(&wt).join("pr-file.txt").exists(),
            "worktree should have the fork PR's file"
        );
        git_remove_worktree(Path::new(&wt), Some("fork-branch"), true).expect("cleanup");
    }

    #[test]
    fn checkout_default_branch_noop_when_already_on_default() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        let default = main_branch(&repo).to_string();
        let current = run_git_permissive(&repo, &["branch", "--show-current"]);
        assert_eq!(current, default, "precondition: should start on default");

        let reflog_before = run_git_permissive(&repo, &["reflog", "HEAD"])
            .lines()
            .count();

        let result = checkout_default_branch(&repo).expect("checkout should succeed");
        assert_eq!(result, Some(default));

        let reflog_after = run_git_permissive(&repo, &["reflog", "HEAD"])
            .lines()
            .count();
        assert_eq!(
            reflog_before, reflog_after,
            "no-op path must not add a reflog entry for a redundant checkout"
        );
    }

    #[test]
    fn checkout_default_branch_returns_none_when_no_default_exists() {
        let dir = TempDir::new().expect("tmp");
        let repo = dir.path().to_path_buf();
        run_git(&repo, &["init"]).expect("init");

        let result = checkout_default_branch(&repo).expect("should not Err on unborn repo");
        assert!(result.is_none(), "expected None, got {:?}", result);
    }

    #[test]
    fn checkout_default_branch_errs_on_dirty_conflict_and_preserves_branch() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        let default = main_branch(&repo).to_string();

        std::fs::write(repo.join("shared.txt"), "default content\n").unwrap();
        run_git(&repo, &["add", "shared.txt"]).unwrap();
        run_git(&repo, &["commit", "-m", "add shared on default"]).unwrap();

        run_git(&repo, &["checkout", "-b", "feature/x"]).unwrap();
        run_git(&repo, &["rm", "shared.txt"]).unwrap();
        run_git(&repo, &["commit", "-m", "remove shared on feature"]).unwrap();

        std::fs::write(repo.join("shared.txt"), "local dirty content\n").unwrap();

        let err = checkout_default_branch(&repo).expect_err("should refuse to overwrite");
        assert!(
            err.contains("would be overwritten") || err.contains("Aborting"),
            "expected git's 'would be overwritten' message, got: {err}"
        );

        let after = run_git_permissive(&repo, &["branch", "--show-current"]);
        assert_eq!(after, "feature/x", "branch must be unchanged after failed checkout");
        let _ = default;
    }

    #[test]
    fn checkout_default_branch_uses_origin_head_for_non_standard_default() {
        let (_dir, local, _remote) = setup_test_repo_with_remote();
        git_config(&local);

        run_git(&local, &["checkout", "-b", "develop"]).expect("create develop");
        std::fs::write(local.join("d.txt"), "dev").unwrap();
        run_git(&local, &["add", "d.txt"]).unwrap();
        run_git(&local, &["commit", "-m", "dev commit"]).unwrap();
        run_git(&local, &["push", "-u", "origin", "develop"]).expect("push develop");

        run_git(
            &local,
            &["symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop"],
        )
        .expect("set origin/HEAD to develop");

        run_git(&local, &["checkout", "-b", "feature/custom-default"]).expect("feature");

        let result = checkout_default_branch(&local).expect("checkout should succeed");
        assert_eq!(
            result,
            Some("develop".to_string()),
            "should resolve default via origin/HEAD, not hardcoded main/master"
        );

        let after = run_git_permissive(&local, &["branch", "--show-current"]);
        assert_eq!(after, "develop");
    }

    #[test]
    fn checkout_default_branch_errs_during_rebase() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);
        let default = main_branch(&repo).to_string();

        std::fs::write(repo.join("a.txt"), "a\n").unwrap();
        run_git(&repo, &["add", "a.txt"]).unwrap();
        run_git(&repo, &["commit", "-m", "a on default"]).unwrap();

        run_git(&repo, &["checkout", "-b", "feature/x"]).unwrap();
        std::fs::write(repo.join("a.txt"), "a-feature\n").unwrap();
        run_git(&repo, &["commit", "-am", "a on feature"]).unwrap();

        run_git(&repo, &["checkout", &default]).unwrap();
        std::fs::write(repo.join("a.txt"), "a-default\n").unwrap();
        run_git(&repo, &["commit", "-am", "a on default v2"]).unwrap();
        run_git(&repo, &["checkout", "feature/x"]).unwrap();

        let (_out, _err, _ok) = run_git_full(&repo, &["rebase", &default]).unwrap();
        let rebase_in_progress = repo.join(".git/rebase-apply").exists()
            || repo.join(".git/rebase-merge").exists();
        assert!(
            rebase_in_progress,
            "test precondition failed: rebase didn't start"
        );

        // checkout should fail; branch stays on the rebase head (feature/x
        // or a detached HEAD, depending on git version — what matters is
        // that it's NOT the default).
        let result = checkout_default_branch(&repo);
        assert!(
            result.is_err(),
            "expected Err while rebase is in progress, got {:?}",
            result
        );

        let _ = run_git(&repo, &["rebase", "--abort"]);
    }

    #[test]
    fn checkout_default_branch_falls_back_to_main_then_master_without_origin_head() {
        let (_dir, repo) = setup_test_repo();
        git_config(&repo);

        let current = run_git_permissive(&repo, &["branch", "--show-current"]);
        if current == "master" {
            run_git(&repo, &["branch", "-m", "master", "main"]).expect("rename to main");
        }
        let origin_head = run_git(&repo, &["symbolic-ref", "refs/remotes/origin/HEAD"]);
        assert!(origin_head.is_err(), "precondition: origin/HEAD shouldn't exist");

        run_git(&repo, &["checkout", "-b", "feature/y"]).unwrap();
        let result = checkout_default_branch(&repo).expect("should fall back to main");
        assert_eq!(result, Some("main".to_string()), "expected fallback to 'main'");
        assert_eq!(run_git_permissive(&repo, &["branch", "--show-current"]), "main");

        run_git(&repo, &["branch", "-m", "main", "master"]).expect("rename to master");
        run_git(&repo, &["checkout", "feature/y"]).unwrap();
        let result = checkout_default_branch(&repo).expect("should fall back to master");
        assert_eq!(result, Some("master".to_string()), "expected fallback to 'master'");
        assert_eq!(run_git_permissive(&repo, &["branch", "--show-current"]), "master");
    }
}

#[cfg(test)]
mod worktree_guard_tests {

    use super::*;
    use std::process::Command;
    use tempfile::TempDir;

    fn run(dir: &Path, args: &[&str]) {
        let out = Command::new("git")
            .arg("-C")
            .arg(dir)
            .args(args)
            .output()
            .expect("git spawn");
        assert!(
            out.status.success(),
            "git {args:?}: {}",
            String::from_utf8_lossy(&out.stderr)
        );
    }

    fn init_repo(dir: &Path) {
        run(dir, &["init", "--initial-branch=main"]);
        run(dir, &["config", "user.email", "test@example.com"]);
        run(dir, &["config", "user.name", "Test"]);
        std::fs::write(dir.join("README.md"), "hi").unwrap();
        run(dir, &["add", "."]);
        run(dir, &["commit", "-m", "init"]);
    }

    /// CONTRACT: the frontend's force-escalation detects a guard
    /// refusal by regex-matching /use force/i on the error message, so
    /// the "Use force to override." suffix is load-bearing. This test
    /// pins the wording; changing it silently breaks the escalation UI.
    #[test]
    fn dirty_worktree_error_carries_use_force_contract_suffix() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        std::fs::write(repo.join("dirty.txt"), "uncommitted").unwrap();

        let err = ensure_worktree_removable(&repo)
            .expect_err("a dirty worktree must refuse removal");
        assert!(
            err.contains("uncommitted change(s)"),
            "unexpected guard message: {err}"
        );
        assert!(
            err.contains("Use force to override."),
            "guard error lost the frontend's /use force/i contract suffix: {err}"
        );
    }

    #[test]
    fn worktree_guard_detects_untracked_files_hidden_by_config() {
        let tmp = TempDir::new().unwrap();
        init_repo(tmp.path());
        run(tmp.path(), &["config", "status.showUntrackedFiles", "no"]);
        std::fs::create_dir(tmp.path().join("untracked")).unwrap();
        std::fs::write(tmp.path().join("untracked/notes.txt"), "local work").unwrap();
        assert!(run_git(tmp.path(), &["status", "--porcelain"]).unwrap().is_empty());

        let error = ensure_worktree_removable(tmp.path())
            .expect_err("hidden untracked files must block workspace deletion");
        assert!(error.contains("uncommitted change(s)"));
        assert!(error.contains("Use force to override."));
        assert!(tmp.path().join("untracked/notes.txt").exists());
    }

    #[test]
    fn unreadable_status_refuses_instead_of_reading_as_clean() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        std::fs::write(repo.join("dirty.txt"), "uncommitted").unwrap();
        // A corrupt index makes `git status` fail outright.
        std::fs::write(repo.join(".git/index"), "not an index").unwrap();

        let err = ensure_worktree_removable(&repo)
            .expect_err("a status that fails must not pass as a clean tree");
        assert!(err.contains("Use force to override."), "unexpected guard message: {err}");
    }

    #[test]
    fn missing_or_clean_worktree_is_removable() {
        let tmp = TempDir::new().unwrap();
        assert_eq!(ensure_worktree_removable(&tmp.path().join("gone")), Ok(()));
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        assert_eq!(ensure_worktree_removable(&repo), Ok(()));
    }

    /// `git_branch_exists` must see local branches, branches on ANY
    /// remote by shortname (the old list-scan false-negatived on
    /// non-origin remotes, whose entries come back qualified like
    /// "upstream/feature/x"), and report absence via exit status.
    #[test]
    fn branch_exists_matches_local_and_any_remote_shortname() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);
        run(&repo, &["branch", "feature/local-branch"]);
        run(
            &repo,
            &["update-ref", "refs/remotes/upstream/feature/remote-only", "HEAD"],
        );

        assert!(git_branch_exists(&repo, "main"));
        assert!(git_branch_exists(&repo, "feature/local-branch"));
        assert!(
            git_branch_exists(&repo, "feature/remote-only"),
            "shortname must match refs/remotes/<any-remote>/<branch>"
        );
        assert!(!git_branch_exists(&repo, "feature/nope"));
    }

    /// A TAG sharing a deleted branch's name must NOT count as the branch
    /// existing. The old bare `show-ref -- <name>` matched refs/tags/<name>
    /// too, so the unarchive pre-flight would pass and `git worktree add`
    /// would resolve the tag and check it out in detached HEAD. Verifying
    /// refs/heads/ (and refs/remotes/) excludes tags entirely.
    #[test]
    fn branch_exists_ignores_same_named_tag() {
        let tmp = TempDir::new().unwrap();
        let repo = tmp.path().join("repo");
        std::fs::create_dir_all(&repo).unwrap();
        init_repo(&repo);

        run(&repo, &["branch", "release/1.0"]);
        run(&repo, &["branch", "-D", "release/1.0"]);
        run(&repo, &["tag", "release/1.0"]);

        assert!(
            !git_branch_exists(&repo, "release/1.0"),
            "a same-named tag must not be mistaken for a live branch"
        );
    }
}
