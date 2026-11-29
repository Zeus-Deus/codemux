//! Installing plugins from GitHub at a pinned commit.
//!
//! Nothing from the repository runs: no checkout, no hooks, no scripts, no
//! npm. The installer makes a private bare repository, fetches exactly one
//! commit (shallow and blobless, over https only), checks that a branch or tag
//! of the repository contains it, lists the plugin folder's tree and reads
//! its regular files' blobs. Those files go to
//! `<root>/.staging-<id>.<n>`, the install marker is written, and the staging
//! folder is renamed over `<root>/<id>`. A crash in between leaves only
//! dot-folders, which [`recover`] tidies on the next listing.

use super::{InstallMarker, ENTRY_FILE, MARKER_FILE, MAX_SOURCE_BYTES};
use std::{
    io::{Read, Write},
    path::{Component, Path, PathBuf},
    process::{Child, Command, Stdio},
    sync::{atomic::{AtomicBool, Ordering}, Arc},
    time::{Duration, Instant},
};

/// Start of the error when the bounded search gives up. Callers add what the
/// user can do about it, which differs for a catalog pin and a typed commit.
pub(crate) const PROVENANCE_UNCONFIRMED: &str = "Could not confirm commit";

/// Files copied from the plugin folder (non-recursive), and their total size.
pub const MAX_FILES: usize = 64;
pub const MAX_TOTAL_BYTES: u64 = 32 * 1024 * 1024;
const GIT_TIMEOUT: Duration = Duration::from_secs(90);
// Checked during and after Git commands that can fetch objects. This is a
// sampled guard, not a filesystem quota: an in-flight pack can exceed it.
const MAX_GIT_REPO_BYTES: u64 = 64 * 1024 * 1024;
const MAX_PROVENANCE_BYTES: u64 = MAX_GIT_REPO_BYTES;
const GIT_DISK_LIMIT: &str = "Git download exceeded its disk limit";
const GIT_DEADLINE: &str = "Git took too long; check your connection and try again";
/// How many commits back from each branch and tag tip a pinned commit is
/// searched for: fetch this much history (commits only), look, then go
/// deeper, and give up after the last.
const PROVENANCE_DEPTHS: &[u32] = &[100, 1000, 5000];

// ── URLs ──────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RepoUrl {
    /// `https://github.com/<owner>/<repo>`, normalised.
    pub repo: String,
    pub owner: String,
    pub name: String,
    /// Whatever followed `/tree/` in the URL (ref and maybe a folder).
    pub tree: Option<String>,
}

fn segment_ok(s: &str) -> bool {
    !s.is_empty()
        && s.len() <= 100
        && s != "."
        && s != ".."
        && s.bytes().all(|b| b.is_ascii_alphanumeric() || b"-_.".contains(&b))
}

/// Accepts `https://github.com/<owner>/<repo>` (optionally `.git`, a trailing
/// slash, or `/tree/<ref>[/<folder>]`). Nothing else: no other host, no
/// credentials, no ports, no query.
pub fn parse_repo(input: &str) -> Result<RepoUrl, String> {
    let bad = || "Enter a GitHub repository URL like https://github.com/owner/repo".to_string();
    let url = url::Url::parse(input.trim()).map_err(|_| bad())?;
    if url.scheme() != "https"
        || url.host_str() != Some("github.com")
        || url.port().is_some()
        || !url.username().is_empty()
        || url.password().is_some()
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(bad());
    }
    let parts: Vec<&str> = url.path().trim_matches('/').split('/').collect();
    if parts.len() < 2 {
        return Err(bad());
    }
    let owner = parts[0];
    let name = parts[1].strip_suffix(".git").unwrap_or(parts[1]);
    if !segment_ok(owner) || !segment_ok(name) {
        return Err(bad());
    }
    let tree = match parts.get(2) {
        None => None,
        Some(&"tree") if parts.len() > 3 => Some(parts[3..].join("/")),
        Some(_) => return Err(bad()),
    };
    if let Some(tree) = &tree {
        check_subdir(tree)?;
    }
    Ok(RepoUrl {
        repo: format!("https://github.com/{owner}/{name}"),
        owner: owner.into(),
        name: name.into(),
        tree,
    })
}

/// A folder inside the repository: relative, forward slashes, no `.`/`..`.
pub fn check_subdir(subdir: &str) -> Result<(), String> {
    let ok = !subdir.is_empty()
        && subdir.len() <= 400
        && !subdir.starts_with('/')
        && !subdir.contains('\\')
        && subdir
            .split('/')
            .all(|s| !s.is_empty() && s != "." && s != ".." && !s.chars().any(char::is_control));
    if ok {
        Ok(())
    } else {
        Err(format!("\"{subdir}\" is not a folder inside the repository"))
    }
}

fn is_sha(value: &str) -> bool {
    super::catalog::is_sha(value)
}

// ── git ───────────────────────────────────────────────────────────────

/// A private bare repository driven with a locked-down git: no system or
/// global config, no prompts, no credential helpers, https only.
pub struct Git {
    exe: PathBuf,
    dir: tempfile::TempDir,
    disk_limit: u64,
    /// Tests fetch from a local bare repository over `file://`.
    allow_file: bool,
}

fn stop_git_tree(child: &mut Child, #[cfg(windows)] job: &super::platform_runtime::windows_job::OwnedJob) {
    // The child has not been reaped when this is called, so its PID still
    // identifies the private process group and cannot have been reused.
    #[cfg(unix)]
    if child.id() > 1 {
        unsafe { libc::killpg(child.id() as libc::pid_t, libc::SIGKILL) };
    }
    #[cfg(windows)]
    job.terminate();
    let _ = child.kill();
    let _ = child.wait();
}

fn directory_budget_exceeded(root: &Path, limit: u64) -> Result<bool, String> {
    let mut pending = vec![root.to_path_buf()];
    let mut bytes = 0u64;
    let mut entries_seen = 0;
    while let Some(dir) = pending.pop() {
        let entries = match std::fs::read_dir(&dir) {
            Ok(entries) => entries,
            Err(error) if dir != root && error.kind() == std::io::ErrorKind::NotFound => continue,
            Err(error) => return Err(format!("Cannot inspect plugin verification files: {error}")),
        };
        for entry in entries {
            entries_seen += 1;
            if entries_seen > 10_000 { return Ok(true); }
            let entry = match entry {
                Ok(entry) => entry,
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(format!("Cannot inspect plugin verification files: {error}")),
            };
            let meta = match entry.metadata() {
                Ok(meta) => meta,
                // Git atomically renames temporary pack files during a fetch.
                Err(error) if error.kind() == std::io::ErrorKind::NotFound => continue,
                Err(error) => return Err(format!("Cannot inspect plugin verification files: {error}")),
            };
            if meta.is_dir() {
                pending.push(entry.path());
            } else {
                bytes = bytes.saturating_add(meta.len());
                if bytes > limit { return Ok(true); }
            }
        }
    }
    Ok(false)
}

impl Git {
    pub fn new() -> Result<Self, String> {
        let exe = which::which("git").map_err(|_| "Git is required to install plugins".to_string())?;
        Self::with(exe, false)
    }

    pub(crate) fn with(exe: PathBuf, allow_file: bool) -> Result<Self, String> {
        Self::with_by(exe, allow_file, Instant::now() + GIT_TIMEOUT)
    }

    fn with_by(exe: PathBuf, allow_file: bool, deadline: Instant) -> Result<Self, String> {
        let dir = tempfile::Builder::new()
            .prefix("codemux-plugin-fetch-")
            .tempdir()
            .map_err(|e| format!("Cannot create a temporary folder: {e}"))?;
        let git = Self { exe, dir, disk_limit: MAX_GIT_REPO_BYTES, allow_file };
        git.run_by(&["init", "--bare", "-q", "--template="], None, 4096, deadline)?;
        Ok(git)
    }

    #[cfg(test)]
    pub(crate) fn with_disk_limit(mut self, bytes: u64) -> Self {
        self.disk_limit = bytes;
        self
    }

    fn command(&self) -> Command {
        let mut cmd = Command::new(&self.exe);
        cmd.env_clear();
        for key in [
            "PATH", "SystemRoot", "HTTPS_PROXY", "https_proxy", "HTTP_PROXY", "http_proxy", "ALL_PROXY",
            "all_proxy", "NO_PROXY", "no_proxy", "SSL_CERT_FILE", "SSL_CERT_DIR",
        ] {
            if let Some(value) = std::env::var_os(key) {
                cmd.env(key, value);
            }
        }
        // Marked like every git Codemux runs (`crate::git::git_command`); the
        // env was cleared above.
        cmd.env(crate::control_identity::AGENT_PROCESS_ENV, crate::git::GIT_PROCESS_KIND)
            .env("GIT_DIR", self.dir.path())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", if cfg!(windows) { "NUL" } else { "/dev/null" })
            .env("GIT_TERMINAL_PROMPT", "0")
            .env("GCM_INTERACTIVE", "never")
            .env("LC_ALL", "C")
            .current_dir(self.dir.path())
            .args(["-c", "protocol.allow=never"])
            .args([
                "-c",
                if self.allow_file { "protocol.file.allow=always" } else { "protocol.https.allow=always" },
            ])
            .args(["-c", "credential.helper=", "-c", "core.askPass=", "-c", "fetch.fsckObjects=true"]);
        #[cfg(unix)]
        {
            use std::os::unix::process::CommandExt;
            cmd.process_group(0);
        }
        cmd
    }

    /// Run git with a deadline, output cap, and sampled temporary disk guard.
    fn run(&self, args: &[&str], stdin: Option<&[u8]>, max_out: u64) -> Result<Vec<u8>, String> {
        // `cat-file` and `ls-tree` may lazily fetch promisor objects. Guard
        // the initial commit fetch and these reads, not just provenance.
        self.run_by_limited(args, stdin, max_out, Instant::now() + GIT_TIMEOUT, Some(self.disk_limit))
    }

    /// [`Self::run`] with a deadline shared by several commands.
    fn run_by(&self, args: &[&str], stdin: Option<&[u8]>, max_out: u64, deadline: Instant) -> Result<Vec<u8>, String> {
        self.run_by_limited(args, stdin, max_out, deadline, None)
    }

    /// The disk limit covers the entire private repository, including packs
    /// retained from earlier fetches in the same provenance check.
    fn run_by_limited(
        &self,
        args: &[&str],
        stdin: Option<&[u8]>,
        max_out: u64,
        deadline: Instant,
        disk_limit: Option<u64>,
    ) -> Result<Vec<u8>, String> {
        if Instant::now() >= deadline {
            return Err(GIT_DEADLINE.into());
        }
        if let Some(limit) = disk_limit {
            if directory_budget_exceeded(self.dir.path(), limit)? {
                return Err(GIT_DISK_LIMIT.into());
            }
        }
        let mut child = self
            .command()
            .args(args)
            .stdin(if stdin.is_some() { Stdio::piped() } else { Stdio::null() })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .map_err(|e| format!("Cannot run git: {e}"))?;
        #[cfg(windows)]
        let job = match super::platform_runtime::windows_job::OwnedJob::attach_std(&child) {
            Ok(job) => job,
            Err(error) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(error);
            }
        };
        if let (Some(input), Some(mut pipe)) = (stdin, child.stdin.take()) {
            let input = input.to_vec();
            std::thread::spawn(move || {
                let _ = pipe.write_all(&input);
            });
        }
        let mut out_pipe = child.stdout.take().unwrap();
        let mut err_pipe = child.stderr.take().unwrap();
        let output_exceeded = Arc::new(AtomicBool::new(false));
        let output_exceeded_reader = Arc::clone(&output_exceeded);
        let out = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut chunk = [0; 8192];
            while let Ok(n) = out_pipe.read(&mut chunk) {
                if n == 0 { break; }
                let room = max_out.saturating_add(1).saturating_sub(buf.len() as u64) as usize;
                buf.extend_from_slice(&chunk[..n.min(room)]);
                if buf.len() as u64 > max_out {
                    output_exceeded_reader.store(true, Ordering::Relaxed);
                    break;
                }
            }
            buf
        });
        let err = std::thread::spawn(move || {
            let mut buf = Vec::new();
            let mut chunk = [0; 8192];
            while let Ok(n) = err_pipe.read(&mut chunk) {
                if n == 0 { break; }
                let room = (16usize * 1024).saturating_sub(buf.len());
                buf.extend_from_slice(&chunk[..n.min(room)]);
            }
            buf
        });
        let mut next_disk_check = Instant::now();
        let mut child_reaped = false;
        let status = loop {
            if Instant::now() >= deadline {
                break Err(GIT_DEADLINE.to_string());
            }
            if output_exceeded.load(Ordering::Relaxed) {
                break Err("The plugin is larger than the install limit".into());
            }
            if let Some(limit) = disk_limit {
                if Instant::now() >= next_disk_check {
                    match directory_budget_exceeded(self.dir.path(), limit) {
                        Ok(true) => break Err(GIT_DISK_LIMIT.into()),
                        Ok(false) => {}
                        Err(error) => break Err(error),
                    }
                    next_disk_check = Instant::now() + Duration::from_millis(50);
                }
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    child_reaped = true;
                    if let Some(limit) = disk_limit {
                        match directory_budget_exceeded(self.dir.path(), limit) {
                            Ok(true) => break Err(GIT_DISK_LIMIT.into()),
                            Ok(false) => {}
                            Err(error) => break Err(error),
                        }
                    }
                    break Ok(status);
                }
                Ok(None) => {}
                Err(error) => {
                    child_reaped = true;
                    break Err(error.to_string());
                }
            }
            std::thread::sleep(Duration::from_millis(20));
        };
        if status.is_err() && !child_reaped {
            stop_git_tree(&mut child, #[cfg(windows)] &job);
        }
        let out = out.join().unwrap_or_default();
        let err = String::from_utf8_lossy(&err.join().unwrap_or_default()).to_string();
        let status = status?;
        if out.len() as u64 > max_out {
            return Err("The plugin is larger than the install limit".into());
        }
        if !status.success() {
            let line = err.lines().find(|l| !l.trim().is_empty()).unwrap_or("git failed").trim();
            if line.contains("could not read Username")
                || line.contains("Repository not found")
                || line.contains("not found")
            {
                return Err("Repository not found, or it isn't public".into());
            }
            return Err(format!("Git: {line}"));
        }
        Ok(out)
    }

    fn set_origin(&self, url: &str) -> Result<(), String> {
        self.set_origin_by(url, Instant::now() + GIT_TIMEOUT)
    }

    fn set_origin_by(&self, url: &str, deadline: Instant) -> Result<(), String> {
        for args in [
            ["config", "core.repositoryformatversion", "1"].as_slice(),
            &["config", "extensions.partialClone", "origin"],
            &["config", "remote.origin.url", url],
            &["config", "remote.origin.promisor", "true"],
            &["config", "remote.origin.partialclonefilter", "tree:0"],
        ] {
            self.run_by(args, None, 4096, deadline)?;
        }
        Ok(())
    }

    /// Ref names on the remote, for resolving `/tree/<ref>/<folder>`.
    fn remote_refs(&self, url: &str) -> Result<Vec<String>, String> {
        let out = self.run(&["ls-remote", "--heads", "--tags", url], None, 8 * 1024 * 1024)?;
        Ok(String::from_utf8_lossy(&out)
            .lines()
            .filter_map(|l| l.split('\t').nth(1))
            .filter_map(|r| r.strip_prefix("refs/heads/").or_else(|| r.strip_prefix("refs/tags/")))
            .map(|r| r.trim_end_matches("^{}").to_string())
            .collect())
    }

    /// Fetch one commit (by sha, branch, tag or `HEAD`) and return its sha.
    fn fetch(&self, want: &str) -> Result<String, String> {
        let refspec = format!("+{want}:refs/codemux/want");
        self.run(
            &[
                "fetch", "-q", "--no-tags", "--no-write-fetch-head", "--depth", "1", "--filter=tree:0",
                "origin", &refspec,
            ],
            None,
            1024 * 1024,
        )?;
        let out = self.run(&["rev-parse", "--verify", "refs/codemux/want^{commit}"], None, 4096)?;
        let sha = String::from_utf8_lossy(&out).trim().to_string();
        if !is_sha(&sha) {
            return Err("Git returned an unexpected commit id".into());
        }
        if is_sha(want) && sha != want {
            return Err("The fetched commit doesn't match the requested one".into());
        }
        Ok(sha)
    }

    /// Refuse a commit that no branch or tag of `url` contains. GitHub serves
    /// every commit in a fork network (and every pull request head) through
    /// each repository's URL, so without this a fork's commit would install
    /// as if it came from the named repository.
    fn check_on_branch_or_tag(&self, url: &str, sha: &str) -> Result<(), String> {
        self.check_on_branch_or_tag_within(url, sha, PROVENANCE_DEPTHS)
    }

    /// [`Self::check_on_branch_or_tag`], searching `depths` commits back from
    /// each tip in turn. All commands share one deadline and the private
    /// repository has one disk budget across all fetches.
    pub(crate) fn check_on_branch_or_tag_within(&self, url: &str, sha: &str, depths: &[u32]) -> Result<(), String> {
        self.check_on_branch_or_tag_with_budget(url, sha, depths, MAX_PROVENANCE_BYTES)
    }

    pub(crate) fn check_on_branch_or_tag_with_budget(
        &self,
        url: &str,
        sha: &str,
        depths: &[u32],
        disk_budget: u64,
    ) -> Result<(), String> {
        let deadline = Instant::now() + GIT_TIMEOUT;
        let repo = url.strip_suffix(".git").unwrap_or(url);
        let exhausted = |cause: &str| format!("{PROVENANCE_UNCONFIRMED} {} is from {repo}: {cause}.", &sha[..12]);
        let unreachable = || format!(
            "Commit {} isn't on any branch or tag of {repo}. It may come from a fork or a pull request, \
             or its branch was rewritten.",
            &sha[..12]
        );
        let limit_error = |error: String| match error.as_str() {
            GIT_DISK_LIMIT => exhausted(&format!("the verification download exceeded {} MiB", disk_budget / 1_048_576)),
            GIT_DEADLINE => exhausted("the verification took longer than 90 seconds"),
            "The plugin is larger than the install limit" => exhausted("the repository advertises too many refs"),
            _ => error,
        };
        // `HEAD` gives the default branch name. Fetching that ref first lets
        // a common pin succeed without downloading unrelated branch history.
        let out = self.run_by(
            &["ls-remote", "--symref", url, "HEAD", "refs/heads/*", "refs/tags/*"],
            None,
            8 * 1024 * 1024,
            deadline,
        ).map_err(&limit_error)?;
        let listed = String::from_utf8_lossy(&out);
        let default_head = listed.lines().find_map(|line| line.strip_prefix("ref: ")?.split_once("\tHEAD").map(|(name, _)| name.to_string()));
        let mut refs = Vec::new();
        for line in listed.lines() {
            let Some((oid, name)) = line.split_once('\t') else { continue; };
            if !(name.starts_with("refs/heads/") || name.starts_with("refs/tags/")) {
                continue;
            }
            // A peeled annotated tag appears as a second line with `^{}`.
            if oid == sha {
                return Ok(());
            }
            if !name.ends_with("^{}") {
                refs.push(name.to_string());
            }
        }
        refs.sort_by(|a, b| {
            let rank = |name: &str| {
                if default_head.as_deref() == Some(name) { 0 }
                else if name.starts_with("refs/tags/") { 1 }
                else { 2 }
            };
            rank(a).cmp(&rank(b)).then_with(|| b.cmp(a))
        });
        if refs.is_empty() {
            return Err(unreachable());
        }

        // The pin is fetched separately because GitHub also serves fork and
        // pull-request objects by SHA through the repository URL. Only a
        // fetched named ref that contains it can prove its provenance.
        let check = Self::with_by(self.exe.clone(), self.allow_file, deadline).map_err(&limit_error)?;
        check.set_origin_by(url, deadline).map_err(&limit_error)?;
        let fetch = |verifier: &Git, depth: &str, refspec: &str, until: Instant, budget: u64| {
            verifier.run_by_limited(
                &["fetch", "-q", "--no-tags", "--no-write-fetch-head", "--no-auto-gc", "--keep",
                  "--filter=tree:0", "--depth", depth, "origin", refspec],
                None,
                1024 * 1024,
                until,
                Some(budget),
            ).map(drop)
        };
        fetch(&check, "1", &format!("+{sha}:refs/codemux/want"), deadline, disk_budget)
            .map_err(&limit_error)?;
        let search_ref = |verifier: &Git, remote_ref: &str, depth: u32, until: Instant, budget: u64| -> Result<bool, String> {
            let local_ref = remote_ref.replacen("refs/", "refs/codemux/", 1);
            fetch(verifier, &depth.to_string(), &format!("+{remote_ref}:{local_ref}"), until, budget)?;
            let out = verifier.run_by(
                &["for-each-ref", "--count=1", "--contains", sha, "--format=%(refname)",
                  "refs/codemux/heads/", "refs/codemux/tags/"],
                None,
                4096,
                until,
            )?;
            Ok(!String::from_utf8_lossy(&out).trim().is_empty())
        };

        // Search the default branch, then release tags, at the first depth
        // before deepening anything. A pin near a tag should not be starved
        // by a costly deeper default history. The second default round still
        // precedes unrelated branches, which can be much larger.
        let default_ref = default_head.as_ref().filter(|head| refs.contains(head));
        if let Some(first_depth) = depths.first() {
            if let Some(default_ref) = default_ref {
                if search_ref(&check, default_ref, *first_depth, deadline, disk_budget).map_err(&limit_error)? {
                    return Ok(());
                }
            }
            // Try shallow release tags before deepening the default branch.
            // A separate verifier lets a large unrelated tag exhaust only its
            // share of the disk and time budget, then releases its files before
            // the default branch's second pass.
            let tag_budget = disk_budget / 2;
            if tag_budget > 0
                && !directory_budget_exceeded(check.dir.path(), disk_budget - tag_budget)?
                && refs.iter().any(|name| name.starts_with("refs/tags/"))
            {
                let tag_start = Instant::now();
                let tag_deadline = tag_start
                    + (deadline.saturating_duration_since(tag_start) / 3).min(GIT_TIMEOUT / 4);
                let tag_check = Self::with_by(self.exe.clone(), self.allow_file, tag_deadline)
                    .map_err(&limit_error)?;
                tag_check.set_origin_by(url, tag_deadline).map_err(&limit_error)?;
                match fetch(&tag_check, "1", &format!("+{sha}:refs/codemux/want"), tag_deadline, tag_budget) {
                    Ok(()) => {
                        for tag in refs.iter().filter(|name| name.starts_with("refs/tags/")) {
                            match search_ref(&tag_check, tag, *first_depth, tag_deadline, tag_budget) {
                                Ok(true) => return Ok(()),
                                Ok(false) => {}
                                Err(error) if error == GIT_DISK_LIMIT || error == GIT_DEADLINE => break,
                                Err(error) => return Err(limit_error(error)),
                            }
                        }
                    }
                    Err(error) if error == GIT_DISK_LIMIT || error == GIT_DEADLINE => {}
                    Err(error) => return Err(limit_error(error)),
                }
            }
        }
        if let (Some(default_ref), Some(second_depth)) = (default_ref, depths.get(1)) {
            if search_ref(&check, default_ref, *second_depth, deadline, disk_budget).map_err(&limit_error)? {
                return Ok(());
            }
        }
        let has_tags = refs.iter().any(|name| name.starts_with("refs/tags/"));
        let mut searched = 0;
        for (round, depth) in depths.iter().enumerate() {
            for remote_ref in &refs {
                if (round < 2 && default_ref == Some(remote_ref))
                    || (round == 0 && remote_ref.starts_with("refs/tags/"))
                {
                    continue;
                }
                if search_ref(&check, remote_ref, *depth, deadline, disk_budget).map_err(&limit_error)? {
                    return Ok(());
                }
            }
            searched = *depth;
            // Tags were checked in a separate verifier at the first depth.
            // Its shallow state cannot prove anything about `check`, so a
            // complete branch search alone must not declare a tag-only pin
            // unreachable before tags join this verifier in round two.
            if (round > 0 || !has_tags) && !check.shallow_besides(sha)? {
                return Err(unreachable());
            }
        }
        Err(format!(
            "{PROVENANCE_UNCONFIRMED} {} is from {repo} within the last {searched} commits of any branch or tag.",
            &sha[..12]
        ))
    }

    /// Whether any commit other than `sha` has history the shallow fetches
    /// left out (`$GIT_DIR/shallow` lists those boundary commits).
    fn shallow_besides(&self, sha: &str) -> Result<bool, String> {
        match std::fs::read_to_string(self.dir.path().join("shallow")) {
            Ok(list) => Ok(list.lines().map(str::trim).any(|l| !l.is_empty() && l != sha)),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(false),
            Err(e) => Err(format!("Cannot read the fetched history: {e}")),
        }
    }

    /// `(mode, oid, name)` for the entries of one tree (non-recursive).
    fn list_tree(&self, tree: &str) -> Result<Vec<(String, String, String)>, String> {
        let out = self.run(&["ls-tree", "-z", tree], None, 4 * 1024 * 1024)?;
        Ok(out
            .split(|b| *b == 0)
            .filter(|e| !e.is_empty())
            .filter_map(|entry| {
                let entry = String::from_utf8_lossy(entry);
                let (meta, name) = entry.split_once('\t')?;
                let mut meta = meta.split(' ');
                let mode = meta.next()?.to_string();
                let _kind = meta.next()?;
                let oid = meta.next()?.to_string();
                Some((mode, oid, name.to_string()))
            })
            .collect())
    }

    /// An absent path is a candidate miss. Git errors, including limits hit
    /// while fetching a promised tree, must reach the caller unchanged.
    fn list_folder(&self, sha: &str, folder: Option<&str>) -> Result<Vec<(String, String, String)>, String> {
        let mut tree = sha.to_string();
        if let Some(folder) = folder {
            for component in folder.split('/') {
                let entries = self.list_tree(&tree)?;
                let Some((_, oid, _)) = entries.into_iter().find(|(mode, _, name)| {
                    mode == "040000" && name == component
                }) else {
                    return Ok(Vec::new());
                };
                tree = oid;
            }
        }
        self.list_tree(&tree)
    }

    fn read_blobs(&self, oids: &[String]) -> Result<Vec<Vec<u8>>, String> {
        let input = oids.join("\n") + "\n";
        let out = self.run(&["cat-file", "--batch"], Some(input.as_bytes()), MAX_TOTAL_BYTES + 64 * 1024)?;
        let mut blobs = Vec::new();
        let mut rest = out.as_slice();
        for oid in oids {
            let nl = rest.iter().position(|b| *b == b'\n').ok_or("Git returned a short blob list")?;
            let header = String::from_utf8_lossy(&rest[..nl]).to_string();
            let mut parts = header.split(' ');
            if parts.next() != Some(oid.as_str()) || parts.next() != Some("blob") {
                return Err(format!("Git could not read {oid}"));
            }
            let size: usize = parts.next().and_then(|s| s.parse().ok()).ok_or("Bad blob header")?;
            rest = &rest[nl + 1..];
            if rest.len() < size + 1 {
                return Err("Git returned a truncated blob".into());
            }
            blobs.push(rest[..size].to_vec());
            rest = &rest[size + 1..];
        }
        Ok(blobs)
    }
}

// ── fetching a plugin ─────────────────────────────────────────────────

#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct ScannedMeta {
    pub id: Option<String>,
    pub name: Option<String>,
    pub description: Option<String>,
    pub version: Option<String>,
}

/// Best-effort, static read of the default export's `id`, `name`,
/// `description` and `version` string literals. Nothing is evaluated. The
/// loader still checks `plugin.id` equals the folder name.
pub fn scan_meta(source: &str) -> ScannedMeta {
    let start = ["export default", "definePlugin("]
        .iter()
        .filter_map(|m| source.rfind(m))
        .max()
        .unwrap_or(0);
    let field = |name: &str, max: usize| -> Option<String> {
        let re = regex::Regex::new(&format!(r#"\b{name}\s*:\s*["']([^"'\n\\]{{1,{max}}})["']"#)).ok()?;
        re.captures(&source[start..])
            .or_else(|| re.captures(source))
            .map(|c| c[1].trim().to_string())
    };
    ScannedMeta {
        id: field("id", 64).filter(|id| super::valid_id(id)),
        name: field("name", 80),
        description: field("description", 240),
        version: field("version", 40),
    }
}

pub struct Fetched {
    pub sha: String,
    /// The branch or tag the commit was resolved from (for updates); `None`
    /// for a pinned sha or the default branch.
    pub git_ref: Option<String>,
    /// Folder inside the repository that holds `plugin.js`; `None` = root.
    pub subdir: Option<String>,
    pub files: Vec<(String, Vec<u8>)>,
    pub meta: ScannedMeta,
}

fn file_name_ok(name: &str) -> bool {
    let mut components = Path::new(name).components();
    // Separators are forbidden on every platform; Windows drive prefixes
    // must also be rejected before joining a name to the staging folder.
    // Windows trims trailing dots and spaces, so `...` or `.. ` could act as
    // `..`: refuse every name starting with `..`.
    !name.contains('/')
        && !name.contains('\\')
        && !name.starts_with("..")
        && matches!(
            (components.next(), components.next()),
            (Some(Component::Normal(_)), None)
        )
}

/// Resolve `url` (+ optional ref/folder) to one commit and read the plugin
/// folder's regular files. Symlinks, submodules, sub-folders and any
/// `.codemux-plugin.json` in the repository are skipped.
pub fn fetch_plugin(
    git: &Git,
    fetch_url: &str,
    tree: Option<&str>,
    want: Option<&str>,
    subdir: Option<&str>,
) -> Result<Fetched, String> {
    // Keep the lower-level fetch closed too, so a new caller cannot bypass
    // the command-level refusal. `allow_file` is only used by local fixtures.
    if !git.allow_file {
        super::require_bounded_network_git_install()?;
    }
    git.set_origin(fetch_url)?;
    // `/tree/<ref>/<folder>`: the ref may itself contain slashes, so pick the
    // longest remote ref that prefixes it (a leading sha also works).
    let (want, subdir): (String, Option<String>) = match (tree, want) {
        (Some(tree), None) => {
            let first = tree.split('/').next().unwrap_or("");
            if is_sha(first) {
                let rest = tree[first.len()..].trim_start_matches('/');
                (first.to_string(), (!rest.is_empty()).then(|| rest.to_string()))
            } else {
                let refs = git.remote_refs(fetch_url)?;
                let best = refs
                    .iter()
                    .filter(|r| tree == r.as_str() || tree.starts_with(&format!("{r}/")))
                    .max_by_key(|r| r.len())
                    .ok_or_else(|| format!("No branch or tag matches \"{tree}\""))?;
                let rest = tree[best.len()..].trim_start_matches('/');
                (best.clone(), (!rest.is_empty()).then(|| rest.to_string()))
            }
        }
        (_, Some(want)) => (want.to_string(), subdir.map(str::to_string)),
        (None, None) => ("HEAD".to_string(), subdir.map(str::to_string)),
    };
    if let Some(s) = &subdir {
        check_subdir(s)?;
    }
    let sha = git.fetch(&want)?;
    git.check_on_branch_or_tag(fetch_url, &sha)?;
    let git_ref = (!is_sha(&want) && want != "HEAD").then(|| want.clone());

    // Which folder holds plugin.js: the given one, else root, else codemux/.
    let candidates: Vec<Option<String>> = match &subdir {
        Some(s) => vec![Some(s.clone())],
        None => vec![None, Some("codemux".into())],
    };
    let mut chosen = None;
    for folder in candidates {
        let entries = git.list_folder(&sha, folder.as_deref())?;
        if entries.iter().any(|(mode, _, name)| name == ENTRY_FILE && mode.starts_with("100")) {
            chosen = Some((folder, entries));
            break;
        }
    }
    let (folder, entries) = chosen.ok_or_else(|| match &subdir {
        Some(s) => format!("No {ENTRY_FILE} in \"{s}\" at that commit"),
        None => format!("No {ENTRY_FILE} at the repository root or in codemux/"),
    })?;

    // Regular files only (100644 / 100755), never links (120000), trees or
    // submodules (160000), and never a marker the repository brought along.
    let files: Vec<(String, String)> = entries
        .into_iter()
        .filter(|(mode, _, name)| (mode == "100644" || mode == "100755") && name != MARKER_FILE)
        .filter(|(_, _, name)| file_name_ok(name))
        .map(|(_, oid, name)| (name, oid))
        .collect();
    if files.len() > MAX_FILES {
        return Err(format!("The plugin folder has more than {MAX_FILES} files"));
    }
    let blobs = git.read_blobs(&files.iter().map(|(_, oid)| oid.clone()).collect::<Vec<_>>())?;
    let total: u64 = blobs.iter().map(|b| b.len() as u64).sum();
    if total > MAX_TOTAL_BYTES {
        return Err("The plugin is larger than the install limit".into());
    }
    let files: Vec<(String, Vec<u8>)> = files.into_iter().map(|(n, _)| n).zip(blobs).collect();
    let entry = files
        .iter()
        .find(|(n, _)| n == ENTRY_FILE)
        .ok_or_else(|| format!("No {ENTRY_FILE} found"))?;
    if entry.1.len() as u64 > MAX_SOURCE_BYTES {
        return Err(format!("{ENTRY_FILE} is larger than {MAX_SOURCE_BYTES} bytes"));
    }
    let meta = scan_meta(std::str::from_utf8(&entry.1).map_err(|_| format!("{ENTRY_FILE} is not UTF-8"))?);
    Ok(Fetched { sha, git_ref, subdir: folder, files, meta })
}

// ── writing ───────────────────────────────────────────────────────────

fn unique_suffix() -> String {
    format!(
        "{}{}",
        std::process::id(),
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos())
            .unwrap_or(0)
    )
}

/// What already sits at `<root>/<id>`.
#[derive(Debug, PartialEq, Eq)]
pub enum Existing {
    None,
    Installed(InstallMarker),
    Local,
    Link,
}

pub fn existing(root: &Path, id: &str) -> Result<Existing, String> {
    let dir = super::paths::plugin_dir(root, id).map_err(|e| e.to_string())?;
    match std::fs::symlink_metadata(&dir) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(Existing::None),
        Err(e) => Err(e.to_string()),
        Ok(m) if m.file_type().is_symlink() => Ok(Existing::Link),
        Ok(m) if !m.is_dir() => Err(format!("\"{id}\" exists and is not a folder")),
        Ok(_) => Ok(match super::read_marker(&dir)? {
            Some(marker) => Existing::Installed(marker),
            None => Existing::Local,
        }),
    }
}

/// An install replaces `installed` only as its update: the same catalog entry,
/// or a Git install of the same repository. The id comes from the fetched
/// plugin, so another repository declaring it must not take over the folder,
/// and with it the user's on/off decision.
pub fn check_replacement(id: &str, installed: &InstallMarker, marker: &InstallMarker) -> Result<(), String> {
    let same = match (installed.source.as_str(), marker.source.as_str()) {
        // The catalog vouches for its entry even if the entry's repository moves.
        ("catalog", "catalog") => installed.catalog_id.is_some() && installed.catalog_id == marker.catalog_id,
        // GitHub owner and repository names are case-insensitive.
        ("git", "git") => installed.repo.eq_ignore_ascii_case(&marker.repo),
        _ => false,
    };
    if same {
        return Ok(());
    }
    let from = |m: &InstallMarker| match m.source.as_str() {
        "catalog" => format!("the catalog ({})", m.repo),
        "git" => format!("GitHub ({})", m.repo),
        other => format!("{other} ({})", m.repo),
    };
    Err(format!(
        "\"{id}\" is already installed from {}; this install is from {}. Remove it first.",
        from(installed),
        from(marker)
    ))
}

/// Write `files` + marker into a staging folder and swap it over
/// `<root>/<id>`. Refuses to replace a Local folder, a linked folder (the
/// user's own code) or an install from another source.
pub fn write_install(
    root: &Path,
    id: &str,
    files: &[(String, Vec<u8>)],
    marker: &InstallMarker,
) -> Result<(), String> {
    match existing(root, id)? {
        Existing::Local => {
            return Err(format!(
                "A Local plugin folder named \"{id}\" already exists. Remove it first."
            ))
        }
        Existing::Link => {
            return Err(format!("\"{id}\" is a linked folder. Remove the link first."))
        }
        Existing::Installed(installed) => check_replacement(id, &installed, marker)?,
        Existing::None => {}
    }
    let dest = super::paths::plugin_dir(root, id).map_err(|e| e.to_string())?;
    let suffix = unique_suffix();
    let staging = root.join(format!(".staging-{id}.{suffix}"));
    std::fs::create_dir(&staging).map_err(|e| format!("Cannot create the install folder: {e}"))?;
    let write = || -> Result<(), String> {
        for (name, bytes) in files {
            if !file_name_ok(name) || name == MARKER_FILE {
                continue;
            }
            std::fs::write(staging.join(name), bytes).map_err(|e| format!("Cannot write {name}: {e}"))?;
        }
        let json = serde_json::to_vec_pretty(marker).map_err(|e| e.to_string())?;
        std::fs::write(staging.join(MARKER_FILE), json).map_err(|e| format!("Cannot write the marker: {e}"))
    };
    if let Err(error) = write() {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(error);
    }
    if dest.exists() {
        let backup = root.join(format!(".backup-{id}.{suffix}"));
        std::fs::rename(&dest, &backup).map_err(|e| {
            let _ = std::fs::remove_dir_all(&staging);
            format!("Cannot replace the installed copy: {e}")
        })?;
        if let Err(e) = std::fs::rename(&staging, &dest) {
            let _ = std::fs::rename(&backup, &dest);
            let _ = std::fs::remove_dir_all(&staging);
            return Err(format!("Cannot finish the install: {e}"));
        }
        let _ = std::fs::remove_dir_all(&backup);
    } else if let Err(e) = std::fs::rename(&staging, &dest) {
        let _ = std::fs::remove_dir_all(&staging);
        return Err(format!("Cannot finish the install: {e}"));
    }
    Ok(())
}

/// Tidy what an interrupted install left: drop staging folders, and put a
/// backup back when its plugin folder is missing (else drop the backup).
pub fn recover(root: &Path) {
    let Ok(read) = std::fs::read_dir(root) else { return };
    for entry in read.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        let path = entry.path();
        // Never follow a link while tidying.
        let is_dir = std::fs::symlink_metadata(&path).map(|m| m.is_dir()).unwrap_or(false);
        if !is_dir {
            continue;
        }
        if name.starts_with(".staging-") {
            let _ = std::fs::remove_dir_all(&path);
        } else if let Some(rest) = name.strip_prefix(".backup-") {
            let id = rest.split('.').next().unwrap_or("");
            if !super::valid_id(id) {
                continue;
            }
            let dest = root.join(id);
            if std::fs::symlink_metadata(&dest).is_err() {
                let _ = std::fs::rename(&path, &dest);
            } else {
                let _ = std::fs::remove_dir_all(&path);
            }
        }
    }
}

/// The folder id for a git install: the plugin's own id when the source
/// names one, else the repository name made into a valid id.
pub fn folder_id(meta: &ScannedMeta, repo_name: &str) -> Result<String, String> {
    if let Some(id) = &meta.id {
        return Ok(id.clone());
    }
    let mut id: String = repo_name
        .to_ascii_lowercase()
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() { c } else { '-' })
        .collect();
    id = id.trim_matches('-').chars().take(64).collect();
    if super::valid_id(&id) {
        Ok(id)
    } else {
        Err("Couldn't work out the plugin's id".into())
    }
}

pub fn now_rfc3339() -> String {
    chrono::Utc::now().to_rfc3339_opts(chrono::SecondsFormat::Secs, true)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[cfg(unix)]
    #[test]
    fn git_deadline_stops_helper_processes() {
        use std::os::unix::fs::PermissionsExt;

        let temp = tempfile::tempdir().unwrap();
        let wrapper = temp.path().join("git-wrapper");
        let ready = temp.path().join("ready");
        let late_write = temp.path().join("late-write");
        let real_git = which::which("git").unwrap();
        let script = format!(
            "#!/bin/sh\nfor arg in \"$@\"; do\n  if [ \"$arg\" = child-probe ]; then\n    touch \"{}\"\n    (sleep 2; touch \"{}\") &\n    wait\n    exit\n  fi\ndone\nexec \"{}\" \"$@\"\n",
            ready.display(), late_write.display(), real_git.display()
        );
        std::fs::write(&wrapper, script).unwrap();
        std::fs::set_permissions(&wrapper, std::fs::Permissions::from_mode(0o700)).unwrap();
        let git = Git::with(wrapper, true).unwrap();
        let error = git.run_by(&["child-probe"], None, 4096, Instant::now() + Duration::from_secs(1)).unwrap_err();
        assert_eq!(error, GIT_DEADLINE);
        assert!(ready.exists(), "the helper must have started before the deadline");
        std::thread::sleep(Duration::from_millis(2200));
        assert!(!late_write.exists(), "a timed-out Git helper was still running");
    }

    #[test]
    fn plugin_file_names_are_single_normal_components() {
        for name in [ENTRY_FILE, "README.md", ".hidden", "some file.js"] {
            assert!(file_name_ok(name), "{name}");
        }
        for name in [
            "", ".", "..", "...", ".. ", "..evil.js", "../evil.js", "a/../evil.js", "a/b.js", "a\\b.js", "/evil.js", "file.js/",
        ] {
            assert!(!file_name_ok(name), "{name}");
        }
    }

    #[cfg(windows)]
    #[test]
    fn plugin_file_names_reject_windows_prefixes() {
        // A drive-relative name replaces the staging path even without a slash.
        assert_eq!(
            Path::new(r"C:\plugins\.staging-hello").join("d:evil.js"),
            Path::new("d:evil.js")
        );
        for name in [
            "d:evil.js", "D:evil.js", "d:", r"D:\evil.js", r"\evil.js",
            r"\\server\share\evil.js", r"\\?\D:\evil.js",
        ] {
            assert!(!file_name_ok(name), "{name}");
        }
    }
}
