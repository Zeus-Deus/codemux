//! A repository pulled from a host keeps no hooks or program-valued config.
//!
//! A pull copies a workspace from a host, git metadata included. The host is
//! a separate trust domain, and git runs programs named by a repository's own
//! hooks and config. After every pull, [`sanitize_pulled_tree`] finds each git
//! directory that the pulled tree can lead git to, removes its hooks and
//! rewrites its config to an allowlist of inert keys. With no driver, helper
//! or program configured by the repository, attribute files that name drivers
//! have nothing of the repository's to run.
//!
//! The git directories handled are:
//! - the pulled root itself and every directory below it that is named `.git`
//!   or that git would accept as a git directory (it has a valid `HEAD`);
//! - the target of every `.git` file or symlink, and of every `commondir`
//!   file, when it lies inside the pulled tree.
//!
//! Targets outside the tree are local, so they are not touched. Directories
//! that the pull never transfers (see `PULL_EXCLUDED_DIRS`) and object stores
//! are not searched, though pointers into them are still followed.
//!
//! A pull lands in a [`PullStaging`] directory first and is sanitized there,
//! so host content is never present, unsanitized, where the app runs git.
//! Pointers are resolved as git will resolve them once the tree is published
//! at its destination: a path that reaches the destination, by any route,
//! reaches the staged tree.

use std::collections::HashSet;
use std::ffi::OsString;
use std::fs;
use std::io::{Read, Write};
use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};
use std::path::{Component, Path, PathBuf};

/// Config files git reads from a git directory. `config.worktree` applies when
/// `extensions.worktreeConfig` is set, in the main git directory and in each
/// linked worktree's.
const CONFIG_FILES: [&str; 2] = ["config", "config.worktree"];

/// Make every git directory reachable from the pulled tree at `root` safe for
/// local git: no hooks, and config limited to [`is_inert_key`].
///
/// `published` is where the tree's content will be published (`root` itself
/// when it is sanitized in place). Pointers are resolved as if the tree were
/// already there, so one that names the destination by any path counts as
/// inside the tree.
///
/// `skip_dirs` names directories the pull never transfers, so their contents
/// are local. Every problem is collected and reported after the rest of the
/// tree has been handled; a config that cannot be read is removed rather than
/// left in place.
pub(crate) fn sanitize_pulled_tree(
    root: &Path,
    published: &Path,
    skip_dirs: &[&str],
) -> Result<(), String> {
    let root = match fs::canonicalize(root) {
        Ok(root) => root,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", root.display())),
    };
    let published = canonical_destination(published)
        .map_err(|e| format!("{}: {e}", published.display()))?;
    let mut scan = Scan {
        root: root.clone(),
        names: Namespace { staged: root.clone(), published },
        skip_dirs,
        pending: vec![root],
        walked: HashSet::new(),
        git_dir_ids: HashSet::new(),
        git_dirs: Vec::new(),
        errors: Vec::new(),
    };
    scan.walk();
    let Scan { git_dirs, mut errors, .. } = scan;
    for git_dir in &git_dirs {
        if let Err(e) = remove_entry(&git_dir.join("hooks")) {
            errors.push(e);
        }
        for name in CONFIG_FILES {
            if let Err(e) = sanitize_config(&git_dir.join(name)) {
                errors.push(e);
            }
        }
    }
    if errors.is_empty() {
        Ok(())
    } else {
        Err(errors.join("; "))
    }
}

/// The canonical path of `path`, which need not exist yet: its parent is
/// resolved and its own name kept.
fn canonical_destination(path: &Path) -> std::io::Result<PathBuf> {
    match fs::canonicalize(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => {}
        resolved => return resolved,
    }
    let (Some(parent), Some(name)) = (path.parent(), path.file_name()) else {
        return Err(std::io::ErrorKind::NotFound.into());
    };
    let parent = if parent.as_os_str().is_empty() { Path::new(".") } else { parent };
    Ok(fs::canonicalize(parent)?.join(name))
}

/// Paths as git will see them once the staged tree is published: everything
/// under `published` is read from `staged`, everything else from where it is.
struct Namespace {
    /// Canonical staged root.
    staged: PathBuf,
    /// Canonical destination; equal to `staged` for a tree sanitized in place.
    published: PathBuf,
}

impl Namespace {
    /// Where `path`, a symlink-free absolute path in published terms, is
    /// stored now.
    fn backing(&self, path: &Path) -> PathBuf {
        match path.strip_prefix(&self.published) {
            Ok(rest) => self.staged.join(rest),
            Err(_) => path.to_path_buf(),
        }
    }

    /// The published name of a stored path.
    fn published_name(&self, path: &Path) -> PathBuf {
        match path.strip_prefix(&self.staged) {
            Ok(rest) => self.published.join(rest),
            Err(_) => path.to_path_buf(),
        }
    }

    /// Resolve an absolute published path the way the kernel will once the
    /// tree is published, symlinks and `..` included, and return where the
    /// result is stored now. `None` when some component does not exist.
    fn resolve(&self, path: &Path) -> Option<PathBuf> {
        // Bounds symlink loops; the kernel's own limit is of the same order.
        const MAX_LINKS: usize = 40;
        let mut todo: Vec<OsString> = Vec::new();
        push_components(&mut todo, path);
        let mut resolved = PathBuf::from("/");
        let mut links = 0;
        while let Some(part) = todo.pop() {
            if part == ".." {
                resolved.pop();
                continue;
            }
            if part == "/" {
                resolved = PathBuf::from("/");
                continue;
            }
            let next = resolved.join(&part);
            let stored = self.backing(&next);
            let meta = fs::symlink_metadata(&stored).ok()?;
            if meta.file_type().is_symlink() {
                links += 1;
                if links > MAX_LINKS {
                    return None;
                }
                push_components(&mut todo, &fs::read_link(&stored).ok()?);
            } else if todo.is_empty() || meta.is_dir() {
                resolved = next;
            } else {
                return None;
            }
        }
        Some(self.backing(&resolved))
    }
}

/// Queue `path`'s components on a stack so they pop in order. An absolute
/// path starts with `/`, which resets resolution to the root.
fn push_components(todo: &mut Vec<OsString>, path: &Path) {
    for component in path.components().rev() {
        match component {
            Component::RootDir => todo.push("/".into()),
            Component::ParentDir => todo.push("..".into()),
            Component::Normal(name) => todo.push(name.to_os_string()),
            Component::CurDir | Component::Prefix(_) => {}
        }
    }
}

struct Scan<'a> {
    /// Canonical root; every path below comes from `read_dir` or
    /// [`Namespace::resolve`], so none of them passes through a symlink.
    root: PathBuf,
    names: Namespace,
    skip_dirs: &'a [&'a str],
    pending: Vec<PathBuf>,
    walked: HashSet<(u64, u64)>,
    git_dir_ids: HashSet<(u64, u64)>,
    git_dirs: Vec<PathBuf>,
    errors: Vec<String>,
}

impl Scan<'_> {
    fn walk(&mut self) {
        while let Some(dir) = self.pending.pop() {
            let Ok(meta) = fs::symlink_metadata(&dir) else { continue };
            if !meta.is_dir() || !self.walked.insert((meta.dev(), meta.ino())) {
                continue;
            }
            // Git reaches known names inside a directory it cannot list, and
            // the hooks and config inside must be removable.
            if meta.mode() & 0o700 != 0o700 {
                let mode = meta.mode() | 0o700;
                if let Err(e) = fs::set_permissions(&dir, fs::Permissions::from_mode(mode)) {
                    self.errors.push(format!("{}: {e}", dir.display()));
                }
            }
            let is_git_dir = self.git_dir_ids.contains(&(meta.dev(), meta.ino()))
                || dir.file_name().is_some_and(|name| name == ".git")
                || has_git_head(&dir);
            if is_git_dir {
                self.add_git_dir(&dir);
            }
            let entries = match fs::read_dir(&dir) {
                Ok(entries) => entries,
                Err(e) => {
                    self.errors.push(format!("{}: {e}", dir.display()));
                    continue;
                }
            };
            for entry in entries {
                let entry = match entry {
                    Ok(entry) => entry,
                    Err(e) => {
                        self.errors.push(format!("{}: {e}", dir.display()));
                        continue;
                    }
                };
                let Ok(file_type) = entry.file_type() else { continue };
                let name = entry.file_name();
                let path = entry.path();
                if name == ".git" && !file_type.is_dir() {
                    self.follow_dot_git(&dir);
                } else if file_type.is_dir() {
                    let skipped = name.to_str().is_some_and(|name| self.skip_dirs.contains(&name))
                        || (is_git_dir && name == "objects");
                    if !skipped {
                        self.pending.push(path);
                    }
                }
            }
        }
    }

    /// Record a git directory, and the common directory it names.
    fn add_git_dir(&mut self, dir: &Path) {
        let Ok(meta) = fs::symlink_metadata(dir) else { return };
        if !meta.is_dir() || !self.git_dir_ids.insert((meta.dev(), meta.ino())) {
            return;
        }
        self.git_dirs.push(dir.to_path_buf());
        let dir = self.names.published_name(dir);
        let common = self
            .names
            .resolve(&dir.join("commondir"))
            .and_then(|file| read_pointer(&file, None));
        if let Some(common) = common {
            self.follow(&dir.join(common));
        }
    }

    /// Follow a non-directory `.git` entry in `parent`: the directory a
    /// symlink resolves to, or the path a gitfile names. Git resolves a
    /// relative gitfile path against the directory holding `.git`, even
    /// through a symlink.
    fn follow_dot_git(&mut self, parent: &Path) {
        let parent = self.names.published_name(parent);
        let entry = parent.join(".git");
        let Some(stored) = self.names.resolve(&entry) else { return };
        if fs::metadata(&stored).is_ok_and(|meta| meta.is_dir()) {
            self.follow(&entry);
        } else if let Some(path) = read_pointer(&stored, Some("gitdir: ")) {
            self.follow(&parent.join(path));
        }
    }

    /// Treat the directory `target` names, an absolute path in published
    /// terms, as a git directory when it lies inside the tree, and search
    /// below it.
    fn follow(&mut self, target: &Path) {
        let Some(target) = self.names.resolve(target) else { return };
        if target.starts_with(&self.root) && fs::metadata(&target).is_ok_and(|meta| meta.is_dir()) {
            self.add_git_dir(&target);
            self.pending.push(target);
        }
    }
}

/// Read a one-line path file the way git does: an optional required prefix,
/// trailing line endings dropped. Only regular files are read.
fn read_pointer(path: &Path, prefix: Option<&str>) -> Option<PathBuf> {
    use std::os::unix::ffi::OsStrExt;
    if !fs::metadata(path).ok()?.is_file() {
        return None;
    }
    let mut bytes = Vec::new();
    fs::File::open(path).ok()?.take(64 * 1024).read_to_end(&mut bytes).ok()?;
    let mut body = match prefix {
        Some(prefix) => bytes.strip_prefix(prefix.as_bytes())?,
        None => &bytes[..],
    };
    while let Some(rest) = body.strip_suffix(b"\n").or_else(|| body.strip_suffix(b"\r")) {
        body = rest;
    }
    (!body.is_empty()).then(|| PathBuf::from(std::ffi::OsStr::from_bytes(body)))
}

/// Whether `dir` has a `HEAD` git could accept: a symlink, a symbolic ref or
/// an object id. A `HEAD` that cannot be read counts too.
fn has_git_head(dir: &Path) -> bool {
    let head = dir.join("HEAD");
    let Ok(meta) = fs::symlink_metadata(&head) else { return false };
    if !meta.is_file() {
        return true;
    }
    let mut start = Vec::new();
    match fs::File::open(&head).and_then(|file| file.take(64).read_to_end(&mut start)) {
        Ok(_) => {
            start.starts_with(b"ref:")
                || (start.len() >= 40 && start[..40].iter().all(u8::is_ascii_hexdigit))
        }
        Err(_) => true,
    }
}

/// Remove a file, symlink or directory without following symlinks.
fn remove_entry(path: &Path) -> Result<(), String> {
    let result = match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_dir() => fs::remove_dir_all(path),
        Ok(_) => fs::remove_file(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => Err(e),
    };
    result.map_err(|e| format!("{}: {e}", path.display()))
}

/// Keep only inert keys in the config file at `path`. A config git cannot
/// parse, or that is not a regular file, is removed. The file is left
/// byte-for-byte alone when every key is already inert.
fn sanitize_config(path: &Path) -> Result<(), String> {
    match fs::symlink_metadata(path) {
        Ok(meta) if meta.is_file() => {}
        Ok(_) => return remove_entry(path),
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(()),
        Err(e) => return Err(format!("{}: {e}", path.display())),
    }
    let entries = match read_config_entries(path) {
        Ok(Some(entries)) => entries,
        Ok(None) => return remove_entry(path),
        Err(e) => {
            return Err(match remove_entry(path) {
                Ok(()) => e,
                Err(removed) => format!("{e}; {removed}"),
            });
        }
    };
    let total = entries.len();
    let kept: Vec<ConfigEntry> = entries.into_iter().filter(ConfigEntry::is_inert).collect();
    if kept.len() == total {
        return Ok(());
    }
    replace_file(path, &render_config(&kept))
}

/// One `key=value` entry from `git config --list -z`. `value` is `None` for a
/// key written without `=`, which git reads as true.
#[derive(Debug, PartialEq)]
struct ConfigEntry {
    section: String,
    subsection: Option<Vec<u8>>,
    name: String,
    value: Option<Vec<u8>>,
}

impl ConfigEntry {
    fn is_inert(&self) -> bool {
        is_inert_key(&self.section, self.subsection.is_some(), &self.name)
    }
}

/// Config keys a pulled repository keeps: repository format, identity,
/// remotes, branch tracking and a few behaviour switches. None of them names
/// a program, a hook, another config file, a work tree or a URL rewrite.
/// Section and key names arrive lowercased from git.
fn is_inert_key(section: &str, has_subsection: bool, name: &str) -> bool {
    match (section, has_subsection) {
        ("core", false) => matches!(
            name,
            "repositoryformatversion"
                | "bare"
                | "filemode"
                | "logallrefupdates"
                | "symlinks"
                | "ignorecase"
                | "precomposeunicode"
                | "autocrlf"
                | "eol"
                | "sparsecheckout"
                | "sparsecheckoutcone"
        ),
        ("extensions", false) => matches!(
            name,
            "objectformat"
                | "compatobjectformat"
                | "refstorage"
                | "worktreeconfig"
                | "partialclone"
                | "preciousobjects"
        ),
        ("user" | "author" | "committer", false) => matches!(name, "name" | "email"),
        ("init", false) => name == "defaultbranch",
        ("pull", false) => matches!(name, "rebase" | "ff"),
        ("push", false) => matches!(name, "default" | "autosetupremote"),
        ("fetch", false) => name == "prune",
        ("remote", true) => matches!(
            name,
            "url"
                | "pushurl"
                | "fetch"
                | "push"
                | "tagopt"
                | "prune"
                | "mirror"
                | "promisor"
                | "partialclonefilter"
        ),
        ("branch", true) => {
            matches!(name, "remote" | "pushremote" | "merge" | "rebase" | "description")
        }
        ("submodule", true) => matches!(name, "url" | "active"),
        _ => false,
    }
}

/// Parse a config file with git's own parser, reading only that file:
/// `--file` never applies it as repository config, includes stay off, and
/// git runs from `/` so no repository around it is consulted. `Ok(None)`
/// means git rejected the file.
fn read_config_entries(path: &Path) -> Result<Option<Vec<ConfigEntry>>, String> {
    let output = crate::git::git_command()
        .current_dir("/")
        .env_remove("GIT_DIR")
        .env_remove("GIT_WORK_TREE")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", "/dev/null")
        .arg("config")
        .arg("--file")
        .arg(path)
        .args(["--no-includes", "--list", "-z"])
        .stdin(std::process::Stdio::null())
        .output()
        .map_err(|e| format!("could not run git to read {}: {e}", path.display()))?;
    if !output.status.success() {
        return Ok(None);
    }
    let mut entries = Vec::new();
    for record in output.stdout.split(|&b| b == 0).filter(|r| !r.is_empty()) {
        let (key, value) = match record.iter().position(|&b| b == b'\n') {
            Some(i) => (&record[..i], Some(record[i + 1..].to_vec())),
            None => (record, None),
        };
        let (Some(first), Some(last)) = (
            key.iter().position(|&b| b == b'.'),
            key.iter().rposition(|&b| b == b'.'),
        ) else {
            return Ok(None);
        };
        let (Ok(section), Ok(name)) = (
            std::str::from_utf8(&key[..first]),
            std::str::from_utf8(&key[last + 1..]),
        ) else {
            return Ok(None);
        };
        entries.push(ConfigEntry {
            section: section.to_string(),
            subsection: (first != last).then(|| key[first + 1..last].to_vec()),
            name: name.to_string(),
            value,
        });
    }
    Ok(Some(entries))
}

/// Write entries back in git config syntax, quoting every value.
fn render_config(entries: &[ConfigEntry]) -> Vec<u8> {
    let mut out = Vec::new();
    let mut current: Option<(&str, Option<&[u8]>)> = None;
    for entry in entries {
        let header = (entry.section.as_str(), entry.subsection.as_deref());
        if current != Some(header) {
            out.push(b'[');
            out.extend_from_slice(entry.section.as_bytes());
            if let Some(sub) = header.1 {
                out.extend_from_slice(b" \"");
                for &b in sub {
                    if matches!(b, b'\\' | b'"') {
                        out.push(b'\\');
                    }
                    out.push(b);
                }
                out.push(b'"');
            }
            out.extend_from_slice(b"]\n");
            current = Some(header);
        }
        out.push(b'\t');
        out.extend_from_slice(entry.name.as_bytes());
        if let Some(value) = &entry.value {
            out.extend_from_slice(b" = \"");
            for &b in value {
                match b {
                    b'\\' => out.extend_from_slice(b"\\\\"),
                    b'"' => out.extend_from_slice(b"\\\""),
                    b'\n' => out.extend_from_slice(b"\\n"),
                    b'\t' => out.extend_from_slice(b"\\t"),
                    0x08 => out.extend_from_slice(b"\\b"),
                    _ => out.push(b),
                }
            }
            out.push(b'"');
        }
        out.push(b'\n');
    }
    out
}

/// Replace `path` with `contents` through a fresh file renamed over it, so
/// nothing is written through a link.
fn replace_file(path: &Path, contents: &[u8]) -> Result<(), String> {
    let mut temp_name = path.file_name().unwrap_or_default().to_os_string();
    temp_name.push(".codemux-sanitize");
    let temp = path.with_file_name(temp_name);
    remove_entry(&temp)?;
    let written = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&temp)
        .and_then(|mut file| file.write_all(contents))
        .and_then(|_| fs::rename(&temp, path));
    written.map_err(|e| {
        let _ = fs::remove_file(&temp);
        format!("{}: {e}", path.display())
    })
}

/// Name prefix of a staging directory, followed by `<pid>-<random hex>`.
const STAGING_PREFIX: &str = ".codemux-pull-";

/// A private directory beside a pull's destination that the transfer writes
/// into. The app never runs git in it, so the copy can be sanitized there
/// before any of it reaches the destination. Being a sibling keeps it on the
/// destination's filesystem, so publishing can hard-link instead of copy.
///
/// The directory is owner-only and its name unguessable; the transfer goes to
/// [`PullStaging::tree`] inside it, whose mode the transfer sets. It is
/// removed when dropped, whatever way the pull ends.
pub(crate) struct PullStaging {
    dir: Option<PathBuf>,
}

impl PullStaging {
    /// Create a staging directory for a pull into `destination`, first
    /// removing any left in the same place by a process that no longer runs.
    pub(crate) fn create(destination: &Path) -> Result<Self, String> {
        let parent = destination
            .parent()
            .filter(|parent| !parent.as_os_str().is_empty() && destination.file_name().is_some())
            .ok_or_else(|| format!("{}: no parent directory to stage the pull in", destination.display()))?;
        remove_stale_staging(parent);
        let dir = parent.join(format!(
            "{STAGING_PREFIX}{}-{}",
            std::process::id(),
            uuid::Uuid::new_v4().simple()
        ));
        // `create` fails rather than reuse a directory that already exists.
        let private = |path: &Path| {
            fs::DirBuilder::new()
                .mode(0o700)
                .create(path)
                .map_err(|e| format!("could not create staging directory {}: {e}", path.display()))
        };
        private(&dir)?;
        let staging = Self { dir: Some(dir) };
        private(&staging.tree())?;
        Ok(staging)
    }

    /// Where the transfer writes the pulled tree.
    pub(crate) fn tree(&self) -> PathBuf {
        self.dir.as_ref().expect("staging directory is present").join("tree")
    }

    /// Remove the staging directory now.
    pub(crate) fn remove(mut self) -> Result<(), String> {
        let dir = self.dir.take().expect("staging directory is present");
        remove_tree(&dir).map_err(|e| format!("{}: {e}", dir.display()))
    }
}

impl Drop for PullStaging {
    fn drop(&mut self) {
        if let Some(dir) = self.dir.take() {
            // Drop can run on an async worker; removal can take a while.
            std::thread::spawn(move || {
                if let Err(e) = remove_tree(&dir) {
                    eprintln!("[codemux::ssh::pulled_repo] staging {}: {e}", dir.display());
                }
            });
        }
    }
}

/// Remove staging directories in `parent` whose creating process has exited.
/// One still in use belongs to a live process and is left alone.
fn remove_stale_staging(parent: &Path) {
    let Ok(entries) = fs::read_dir(parent) else { return };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let Some(pid) = name.to_str().and_then(staging_owner) else { continue };
        let is_dir = entry.file_type().is_ok_and(|kind| kind.is_dir());
        if is_dir && pid != std::process::id() && !process_exists(pid) {
            if let Err(e) = remove_tree(&entry.path()) {
                eprintln!("[codemux::ssh::pulled_repo] stale staging {}: {e}", entry.path().display());
            }
        }
    }
}

/// The process id in a staging directory's name.
fn staging_owner(name: &str) -> Option<u32> {
    let (pid, random) = name.strip_prefix(STAGING_PREFIX)?.split_once('-')?;
    let valid = random.len() == 32 && random.bytes().all(|b| b.is_ascii_hexdigit());
    valid.then(|| pid.parse().ok()).flatten()
}

fn process_exists(pid: u32) -> bool {
    let Ok(pid) = libc::pid_t::try_from(pid) else { return false };
    // Signal 0 checks for existence; EPERM means it exists under another user.
    let signalled = unsafe { libc::kill(pid, 0) };
    signalled == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::ESRCH)
}

/// Remove `path` and everything below it, without following symlinks. The
/// transfer keeps the host's directory modes, so directories are opened up
/// first; files are only unlinked, never modified, since a staged file can
/// share its inode with a file in the destination.
fn remove_tree(path: &Path) -> std::io::Result<()> {
    let mut pending = vec![path.to_path_buf()];
    while let Some(dir) = pending.pop() {
        let Ok(meta) = fs::symlink_metadata(&dir) else { continue };
        if !meta.is_dir() {
            continue;
        }
        if meta.mode() & 0o700 != 0o700 {
            let _ = fs::set_permissions(&dir, fs::Permissions::from_mode(meta.mode() | 0o700));
        }
        let Ok(entries) = fs::read_dir(&dir) else { continue };
        for entry in entries.flatten() {
            if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
                pending.push(entry.path());
            }
        }
    }
    match fs::remove_dir_all(path) {
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok(()),
        result => result,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::process::Command;

    const SKIP: &[&str] = &["node_modules", "target", "dist", ".next"];

    fn git(dir: &Path, args: &[&str]) -> std::process::Output {
        Command::new("git")
            .current_dir(dir)
            .args(args)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_CONFIG_GLOBAL", "/dev/null")
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .env_remove("GIT_DIR")
            .env_remove("GIT_WORK_TREE")
            .output()
            .unwrap()
    }

    fn git_ok(dir: &Path, args: &[&str]) -> String {
        let out = git(dir, args);
        assert!(out.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&out.stderr));
        String::from_utf8_lossy(&out.stdout).to_string()
    }

    fn init_repo(dir: &Path) {
        fs::create_dir_all(dir).unwrap();
        git_ok(dir, &["init", "-q", "-b", "main"]);
        fs::write(dir.join("a.txt"), "one\n").unwrap();
        git_ok(dir, &["add", "a.txt"]);
        git_ok(dir, &["commit", "-q", "-m", "init"]);
    }

    /// Program-valued settings a host could add, each pointing at a script
    /// that leaves a marker when run.
    fn program_config(marker: &Path) -> String {
        let run = format!("sh -c 'echo ran >> {}'", marker.display());
        format!(
            "[core]\n\tfsmonitor = \"{run}\"\n\thooksPath = hooks-elsewhere\n\tsshCommand = \"{run}\"\n\
             \tpager = \"{run}\"\n\teditor = \"{run}\"\n\tworktree = /\n\
             [diff]\n\texternal = \"{run}\"\n[diff \"x\"]\n\ttextconv = \"{run}\"\n\
             [filter \"x\"]\n\tclean = \"{run}\"\n\tsmudge = \"{run}\"\n[merge \"x\"]\n\tdriver = \"{run}\"\n\
             [credential]\n\thelper = \"!{run}\"\n[alias]\n\tst = \"!{run}\"\n[include]\n\tpath = extra\n\
             [includeIf \"gitdir:/\"]\n\tpath = extra\n[url \"/elsewhere\"]\n\tinsteadOf = origin-url\n\
             [remote \"origin\"]\n\tuploadpack = \"{run}\"\n\treceivepack = \"{run}\"\n\tvcs = x\n\
             [submodule \"s\"]\n\tupdate = \"!{run}\"\n"
        )
    }

    fn add_hook(git_dir: &Path, marker: &Path) {
        let hooks = git_dir.join("hooks");
        fs::create_dir_all(&hooks).unwrap();
        for hook in ["post-checkout", "pre-commit", "post-index-change", "reference-transaction"] {
            let path = hooks.join(hook);
            fs::write(&path, format!("#!/bin/sh\necho ran >> {}\n", marker.display())).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o755)).unwrap();
        }
    }

    fn config_keys(path: &Path) -> Vec<String> {
        read_config_entries(path)
            .unwrap()
            .unwrap()
            .iter()
            .map(|e| {
                let sub = e.subsection.as_ref().map(|s| format!(".{}", String::from_utf8_lossy(s)));
                format!("{}{}.{}", e.section, sub.unwrap_or_default(), e.name)
            })
            .collect()
    }

    fn assert_clean_git_dir(git_dir: &Path) {
        assert!(!git_dir.join("hooks").exists(), "{} kept hooks", git_dir.display());
        for name in CONFIG_FILES {
            let path = git_dir.join(name);
            if path.exists() {
                let entries = read_config_entries(&path).unwrap().unwrap();
                assert!(
                    entries.iter().all(ConfigEntry::is_inert),
                    "{} kept {:?}",
                    path.display(),
                    config_keys(&path)
                );
            }
        }
    }

    #[test]
    fn pulled_checkout_keeps_no_hooks_or_program_config_and_keeps_remotes() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("marker");
        let repo = tmp.path().join("repo");
        init_repo(&repo);
        git_ok(&repo, &["remote", "add", "origin", "https://example.com/r.git"]);
        git_ok(&repo, &["config", "branch.main.remote", "origin"]);
        git_ok(&repo, &["config", "branch.main.merge", "refs/heads/main"]);
        git_ok(&repo, &["config", "user.name", "Some One"]);
        let config = repo.join(".git/config");
        let mut text = fs::read_to_string(&config).unwrap();
        text.push_str(&program_config(&marker));
        fs::write(&config, text).unwrap();
        fs::write(repo.join(".git/extra"), program_config(&marker)).unwrap();
        add_hook(&repo.join(".git"), &marker);
        add_hook(&repo.join("hooks-elsewhere"), &marker);
        fs::write(repo.join(".git/info/attributes"), "* diff=x filter=x merge=x\n").unwrap();

        sanitize_pulled_tree(&repo, &repo, SKIP).unwrap();

        assert_clean_git_dir(&repo.join(".git"));
        assert_eq!(git_ok(&repo, &["config", "remote.origin.url"]).trim(), "https://example.com/r.git");
        assert_eq!(git_ok(&repo, &["config", "branch.main.merge"]).trim(), "refs/heads/main");
        assert_eq!(git_ok(&repo, &["config", "user.name"]).trim(), "Some One");
        assert_eq!(
            git_ok(&repo, &["config", "--get-all", "remote.origin.fetch"]).trim(),
            "+refs/heads/*:refs/remotes/origin/*"
        );
        // Everyday commands the app and the user run start nothing of the repository's.
        fs::write(repo.join("a.txt"), "two\n").unwrap();
        git_ok(&repo, &["status"]);
        git_ok(&repo, &["diff"]);
        git_ok(&repo, &["add", "a.txt"]);
        git_ok(&repo, &["commit", "-q", "-m", "second"]);
        git_ok(&repo, &["checkout", "-q", "-b", "other"]);
        git_ok(&repo, &["worktree", "add", "-q", "../linked", "main"]);
        assert!(!marker.exists(), "a pulled repository ran a program");
    }

    #[test]
    fn config_with_only_inert_keys_is_left_untouched() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        init_repo(&repo);
        git_ok(&repo, &["remote", "add", "origin", "/srv/a \"quoted\" path"]);
        let config = repo.join(".git/config");
        let before = fs::read(&config).unwrap();
        let modified = fs::metadata(&config).unwrap().modified().unwrap();
        sanitize_pulled_tree(&repo, &repo, SKIP).unwrap();
        assert_eq!(fs::read(&config).unwrap(), before);
        assert_eq!(fs::metadata(&config).unwrap().modified().unwrap(), modified);
    }

    #[test]
    fn rewritten_config_reads_back_identically_in_git() {
        use std::os::unix::ffi::OsStrExt;
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        init_repo(&repo);
        let config = repo.join(".git/config");
        let odd_branch = std::ffi::OsStr::from_bytes(b"feat/\xff \"q\" \\x");
        let mut text = fs::read(&config).unwrap();
        text.extend_from_slice(b"[branch \"feat/\xff \\\"q\\\" \\\\x\"]\n\tremote = origin\n\tdescription = \"line one\\nline\\ttwo \\\\ \\\"end\\\"\"\n");
        text.extend_from_slice(b"[remote \"Mixed.Case\"]\n\turl = /a;b # c\n[core]\n\tfsmonitor = x\n[Extensions]\n\tWorktreeConfig\n");
        fs::write(&config, &text).unwrap();
        let mut expected = read_config_entries(&config).unwrap().unwrap();
        expected.retain(ConfigEntry::is_inert);

        sanitize_pulled_tree(&repo, &repo, SKIP).unwrap();

        assert_eq!(read_config_entries(&config).unwrap().unwrap(), expected);
        let sub = format!("branch.{}.remote", odd_branch.to_string_lossy());
        assert!(config_keys(&config).contains(&sub));
        assert!(config_keys(&config).contains(&"remote.Mixed.Case.url".to_string()));
        assert!(config_keys(&config).contains(&"extensions.worktreeconfig".to_string()));
    }

    #[test]
    fn worktree_gitfile_into_the_tree_is_followed_and_outside_parent_is_left_alone() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("marker");
        let parent = tmp.path().join("parent");
        init_repo(&parent);
        git_ok(&parent, &["branch", "feature"]);
        let worktree = tmp.path().join("wt");
        git_ok(&parent, &["worktree", "add", "-q", worktree.to_str().unwrap(), "feature"]);
        // The local parent's own hooks and settings stay as they are.
        add_hook(&parent.join(".git"), &marker);
        git_ok(&parent, &["config", "core.editor", "vi"]);

        // A gitfile can name any directory in the pulled tree that is laid out
        // as a git directory, including one inside an object store.
        let hidden = worktree.join("docs/notes");
        fs::create_dir_all(worktree.join("docs")).unwrap();
        git_ok(tmp.path(), &["clone", "-q", "--bare", parent.to_str().unwrap(), hidden.to_str().unwrap()]);
        fs::write(hidden.join("config"), program_config(&marker)).unwrap();
        add_hook(&hidden, &marker);
        fs::write(worktree.join(".git"), "gitdir: docs/notes\n").unwrap();

        sanitize_pulled_tree(&worktree, &worktree, SKIP).unwrap();
        assert_clean_git_dir(&hidden);
        assert!(parent.join(".git/hooks/post-checkout").exists());
        assert_eq!(git_ok(&parent, &["config", "core.editor"]).trim(), "vi");
    }

    #[test]
    fn gitdir_inside_an_object_store_reached_by_gitfile_is_sanitized() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("marker");
        let repo = tmp.path().join("repo");
        init_repo(&repo);
        let hidden = repo.join(".git/objects/ab/gd");
        git_ok(tmp.path(), &["init", "-q", "--bare", hidden.to_str().unwrap()]);
        fs::write(hidden.join("config"), program_config(&marker)).unwrap();
        add_hook(&hidden, &marker);
        let sub = repo.join("sub");
        fs::create_dir_all(&sub).unwrap();
        fs::write(sub.join(".git"), format!("gitdir: {}\n", hidden.display())).unwrap();

        sanitize_pulled_tree(&repo, &repo, SKIP).unwrap();
        assert_clean_git_dir(&hidden);
    }

    #[test]
    fn symlinked_dot_git_resolves_like_git_and_inside_targets_are_sanitized() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("marker");
        let root = tmp.path().join("pulled");
        let real = root.join("assets/blob");
        fs::create_dir_all(root.join("assets")).unwrap();
        git_ok(tmp.path(), &["init", "-q", "--bare", real.to_str().unwrap()]);
        fs::write(real.join("config"), program_config(&marker)).unwrap();
        add_hook(&real, &marker);
        std::os::unix::fs::symlink("assets/blob", root.join(".git")).unwrap();
        // A symlinked gitfile's relative path is taken from the symlink's directory.
        let other = root.join("pkg/x");
        git_ok(tmp.path(), &["init", "-q", "--bare", other.to_str().unwrap()]);
        fs::write(other.join("config"), program_config(&marker)).unwrap();
        fs::write(root.join("assets/pointer"), "gitdir: x\n").unwrap();
        std::os::unix::fs::symlink("../assets/pointer", root.join("pkg/.git")).unwrap();
        assert_eq!(
            fs::canonicalize(git_ok(&root.join("pkg"), &["rev-parse", "--absolute-git-dir"]).trim()).unwrap(),
            fs::canonicalize(&other).unwrap()
        );

        sanitize_pulled_tree(&root, &root, SKIP).unwrap();
        assert_clean_git_dir(&real);
        assert_clean_git_dir(&other);
    }

    #[test]
    fn per_worktree_config_and_submodule_git_dirs_are_sanitized() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("marker");
        let repo = tmp.path().join("repo");
        init_repo(&repo);
        git_ok(&repo, &["config", "extensions.worktreeConfig", "true"]);
        git_ok(&repo, &["branch", "feature"]);
        git_ok(&repo, &["worktree", "add", "-q", "../wt", "feature"]);
        let git_dir = repo.join(".git");
        fs::write(git_dir.join("config.worktree"), program_config(&marker)).unwrap();
        fs::write(git_dir.join("worktrees/wt/config.worktree"), program_config(&marker)).unwrap();
        let nested = git_dir.join("modules/a/modules/b");
        for module in [git_dir.join("modules/a"), nested.clone()] {
            git_ok(tmp.path(), &["init", "-q", "--bare", module.to_str().unwrap()]);
            fs::write(module.join("config"), program_config(&marker)).unwrap();
            add_hook(&module, &marker);
        }

        sanitize_pulled_tree(&repo, &repo, SKIP).unwrap();
        for dir in [git_dir.clone(), git_dir.join("worktrees/wt"), git_dir.join("modules/a"), nested] {
            assert_clean_git_dir(&dir);
        }
        assert_eq!(git_ok(&repo, &["config", "extensions.worktreeConfig"]).trim(), "true");
        git_ok(&tmp.path().join("wt"), &["status"]);
        assert!(!marker.exists());
    }

    #[test]
    fn common_dir_without_head_and_bare_pulled_root_are_sanitized() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("marker");
        let root = tmp.path().join("pulled");
        let source = tmp.path().join("source");
        init_repo(&source);
        // A git directory whose `commondir` names a directory with no HEAD.
        let (gd, common) = (root.join("a"), root.join("b"));
        fs::create_dir_all(&gd).unwrap();
        copy_dir(&source.join(".git/objects"), &common.join("objects"));
        copy_dir(&source.join(".git/refs"), &common.join("refs"));
        fs::write(gd.join("HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(gd.join("commondir"), "../b\n").unwrap();
        fs::write(common.join("config"), program_config(&marker)).unwrap();
        add_hook(&common, &marker);
        fs::write(root.join(".git"), "gitdir: a\n").unwrap();
        git_ok(&root, &["rev-parse", "--git-common-dir"]);

        sanitize_pulled_tree(&root, &root, SKIP).unwrap();
        assert_clean_git_dir(&common);

        // The pulled root itself laid out as a bare repository.
        let bare = tmp.path().join("bare");
        git_ok(tmp.path(), &["init", "-q", "--bare", bare.to_str().unwrap()]);
        fs::write(bare.join("config"), program_config(&marker)).unwrap();
        add_hook(&bare, &marker);
        sanitize_pulled_tree(&bare, &bare, SKIP).unwrap();
        assert_clean_git_dir(&bare);
    }

    fn copy_dir(from: &Path, to: &Path) {
        fs::create_dir_all(to).unwrap();
        for entry in fs::read_dir(from).unwrap() {
            let entry = entry.unwrap();
            if entry.file_type().unwrap().is_dir() {
                copy_dir(&entry.path(), &to.join(entry.file_name()));
            } else {
                fs::copy(entry.path(), to.join(entry.file_name())).unwrap();
            }
        }
    }

    #[test]
    fn links_out_of_the_tree_are_removed_without_touching_their_targets() {
        let tmp = tempfile::tempdir().unwrap();
        let outside = tmp.path().join("outside");
        fs::create_dir_all(outside.join("hooks")).unwrap();
        fs::write(outside.join("hooks/keep"), "x").unwrap();
        fs::write(outside.join("gitconfig"), "[core]\n\tfsmonitor = x\n").unwrap();
        let repo = tmp.path().join("repo");
        init_repo(&repo);
        let git_dir = repo.join(".git");
        fs::remove_dir_all(git_dir.join("hooks")).unwrap();
        std::os::unix::fs::symlink(outside.join("hooks"), git_dir.join("hooks")).unwrap();
        std::os::unix::fs::symlink(outside.join("gitconfig"), git_dir.join("config.worktree")).unwrap();
        // The rewrite of `config` must not write through a link at its temporary name.
        git_ok(&repo, &["config", "core.fsmonitor", "x"]);
        std::os::unix::fs::symlink(outside.join("gitconfig"), git_dir.join("config.codemux-sanitize")).unwrap();

        sanitize_pulled_tree(&repo, &repo, SKIP).unwrap();
        assert!(fs::symlink_metadata(git_dir.join("hooks")).is_err());
        assert!(fs::symlink_metadata(git_dir.join("config.worktree")).is_err());
        assert!(fs::symlink_metadata(git_dir.join("config.codemux-sanitize")).is_err());
        assert!(fs::symlink_metadata(git_dir.join("config")).unwrap().is_file());
        assert_clean_git_dir(&git_dir);
        assert!(outside.join("hooks/keep").exists());
        assert_eq!(fs::read_to_string(outside.join("gitconfig")).unwrap(), "[core]\n\tfsmonitor = x\n");
    }

    #[test]
    fn unparseable_config_is_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let repo = tmp.path().join("repo");
        init_repo(&repo);
        fs::write(repo.join(".git/config"), "[core\n\tfsmonitor = x\n").unwrap();
        sanitize_pulled_tree(&repo, &repo, SKIP).unwrap();
        assert!(!repo.join(".git/config").exists());
        git_ok(&repo, &["status"]);
    }

    #[test]
    fn git_dirs_inside_unlistable_directories_are_found() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("marker");
        let root = tmp.path().join("pulled");
        let sub = root.join("vendor/lib");
        git_ok(tmp.path(), &["init", "-q", sub.to_str().unwrap()]);
        fs::write(sub.join(".git/config"), program_config(&marker)).unwrap();
        add_hook(&sub.join(".git"), &marker);
        fs::set_permissions(root.join("vendor"), fs::Permissions::from_mode(0o111)).unwrap();

        let result = sanitize_pulled_tree(&root, &root, SKIP);
        fs::set_permissions(root.join("vendor"), fs::Permissions::from_mode(0o755)).unwrap();
        result.unwrap();
        assert_clean_git_dir(&sub.join(".git"));
    }

    #[test]
    fn directories_the_pull_never_transfers_are_not_searched() {
        let tmp = tempfile::tempdir().unwrap();
        let root = tmp.path().join("pulled");
        let local = root.join("node_modules/pkg");
        git_ok(tmp.path(), &["init", "-q", local.to_str().unwrap()]);
        git_ok(&local, &["config", "core.editor", "vi"]);
        sanitize_pulled_tree(&root, &root, SKIP).unwrap();
        assert_eq!(git_ok(&local, &["config", "core.editor"]).trim(), "vi");
    }

    #[test]
    fn pointers_naming_the_destination_reach_the_staged_tree() {
        let tmp = tempfile::tempdir().unwrap();
        let marker = tmp.path().join("marker");
        let dest = tmp.path().join("checkout");
        let staged = tmp.path().join(".codemux-pull-1-x/tree");
        // The destination already holds local git directories at the same
        // paths; they are not the copy being checked and stay as they are.
        for name in ["b", "c"] {
            git_ok(tmp.path(), &["init", "-q", "--bare", dest.join(name).to_str().unwrap()]);
            fs::write(dest.join(name).join("config"), "[core]\n\teditor = vi\n").unwrap();
        }
        let dest_abs = fs::canonicalize(&dest).unwrap();
        // A git directory whose common directories, which have no HEAD, are
        // named by the destination's absolute path and by a relative path
        // that climbs out of the tree and back in by its name.
        fs::create_dir_all(staged.join("a")).unwrap();
        fs::write(staged.join("a/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(staged.join("a/commondir"), format!("{}\n", dest_abs.join("b").display())).unwrap();
        fs::write(staged.join(".git"), "gitdir: a\n").unwrap();
        fs::create_dir_all(staged.join("w/gd")).unwrap();
        fs::write(staged.join("w/gd/HEAD"), "ref: refs/heads/main\n").unwrap();
        fs::write(staged.join("w/gd/commondir"), "../../../checkout/c\n").unwrap();
        fs::write(staged.join("w/.git"), "gitdir: gd\n").unwrap();
        for name in ["b", "c"] {
            fs::create_dir_all(staged.join(name)).unwrap();
            fs::write(staged.join(name).join("config"), program_config(&marker)).unwrap();
            add_hook(&staged.join(name), &marker);
        }
        // A symlinked `.git` and a gitfile naming a git directory inside an
        // object store, through a symlink outside the tree to the destination.
        let hidden = staged.join("repo/.git/objects/ab/gd");
        git_ok(tmp.path(), &["init", "-q", "--bare", hidden.to_str().unwrap()]);
        fs::write(hidden.join("config"), program_config(&marker)).unwrap();
        add_hook(&hidden, &marker);
        fs::create_dir_all(staged.join("s")).unwrap();
        std::os::unix::fs::symlink(dest_abs.join("repo/.git/objects/ab/gd"), staged.join("s/.git")).unwrap();
        let elsewhere = tmp.path().join("elsewhere");
        std::os::unix::fs::symlink(&dest_abs, &elsewhere).unwrap();
        let hidden2 = staged.join("repo/.git/objects/cd/gd");
        git_ok(tmp.path(), &["init", "-q", "--bare", hidden2.to_str().unwrap()]);
        fs::write(hidden2.join("config"), program_config(&marker)).unwrap();
        fs::create_dir_all(staged.join("t")).unwrap();
        fs::write(
            staged.join("t/.git"),
            format!("gitdir: {}\n", elsewhere.join("repo/.git/objects/cd/gd").display()),
        )
        .unwrap();

        sanitize_pulled_tree(&staged, &dest, SKIP).unwrap();

        for dir in [staged.join("b"), staged.join("c"), hidden, hidden2] {
            assert_clean_git_dir(&dir);
        }
        for name in ["b", "c"] {
            assert_eq!(git_ok(&dest.join(name), &["config", "core.editor"]).trim(), "vi");
        }
    }

    #[test]
    fn staging_is_a_private_sibling_and_stale_ones_are_removed() {
        let tmp = tempfile::tempdir().unwrap();
        let dest = tmp.path().join("checkout");
        // Left by a process that no longer runs, with a directory the owner
        // cannot write to; and one whose owner still runs.
        let mut child = Command::new("true").spawn().unwrap();
        let dead = child.id();
        child.wait().unwrap();
        let random = "0123456789abcdef0123456789abcdef";
        let stale = tmp.path().join(format!("{STAGING_PREFIX}{dead}-{random}"));
        fs::create_dir_all(stale.join("tree/ro")).unwrap();
        fs::set_permissions(stale.join("tree/ro"), fs::Permissions::from_mode(0o500)).unwrap();
        let live = tmp.path().join(format!("{STAGING_PREFIX}1-{random}"));
        fs::create_dir_all(&live).unwrap();

        let staging = PullStaging::create(&dest).unwrap();
        let dir = staging.tree().parent().unwrap().to_path_buf();
        assert_eq!(dir.parent(), Some(tmp.path()));
        let name = dir.file_name().unwrap().to_str().unwrap().to_string();
        assert_eq!(staging_owner(&name), Some(std::process::id()));
        assert_eq!(fs::metadata(&dir).unwrap().mode() & 0o777, 0o700);
        assert!(!stale.exists());
        assert!(live.exists());
        assert!(!dest.exists());

        staging.remove().unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn missing_root_is_not_an_error() {
        let tmp = tempfile::tempdir().unwrap();
        sanitize_pulled_tree(&tmp.path().join("absent"), &tmp.path().join("absent"), SKIP).unwrap();
    }
}
