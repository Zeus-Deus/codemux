//! Cross-platform path helpers for the workspaces feature.
//!
//! Lives outside `src/ssh/` (which is `#[cfg(unix)]` because the SSH
//! transport modules only compile on Unix) so Windows builds can use
//! these pure path-sanitisation functions without dragging in the SSH
//! machinery. The function bodies are identical to the legacy
//! `src/ssh/push.rs` definitions — `src::ssh::push` re-exports from
//! here to keep existing Unix call sites working unchanged.

use std::path::{Path, PathBuf};

fn sanitize_segment(s: &str) -> String {
    let segment = s.chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '_' || c == '-' || c == '.' {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .to_string();
    if segment == "." || segment == ".." {
        String::new()
    } else {
        segment
    }
}

pub fn project_dir_component(project_uid: Option<&str>, project_name: &str) -> String {
    let base = {
        let b = sanitize_segment(project_name);
        if b.is_empty() {
            "workspace".to_string()
        } else {
            b
        }
    };
    match project_uid.map(sanitize_segment).filter(|u| !u.is_empty()) {
        Some(uid) => {
            let short: String = uid.chars().filter(|c| *c != '-').take(8).collect();
            if short.is_empty() {
                base
            } else {
                format!("{base}-{short}")
            }
        }
        None => base,
    }
}

/// The canonical worktree path layout used by push, pull, and
/// adoption across every platform:
///
/// ```text
/// ~/.codemux/worktrees/<project>/<branch>
/// ```
///
/// Sanitises both segments to ASCII-alphanumeric + `_`, `-`, `.` —
/// anything else becomes `-`. Empty inputs default to `workspace`
/// and `main` respectively so callers never end up with a path that
/// has a literally-empty directory component.
///
/// Returns a path with a literal `~/` prefix; callers expand
/// (`dirs::home_dir().join(rest)`) when they need an absolute path
/// for filesystem ops. The `~/` form is kept for the SSH-side
/// rsync target which lets the remote shell do the expansion.
pub fn conventional_remote_path(project_name: &str, branch: &str) -> PathBuf {
    conventional_remote_path_keyed(None, project_name, branch)
}

pub fn conventional_remote_path_keyed(
    project_uid: Option<&str>,
    project_name: &str,
    branch: &str,
) -> PathBuf {
    let p = project_dir_component(project_uid, project_name);
    let b = {
        let b = sanitize_segment(branch);
        if b.is_empty() {
            "main".to_string()
        } else {
            b
        }
    };
    PathBuf::from(format!("~/.codemux/worktrees/{p}/{b}"))
}

/// Expand a `~/` prefix using the OS-detected home dir. Returns the
/// The canonical layout for a repo ROOT (default-branch) checkout:
///
/// ```text
/// ~/.codemux/projects/<project>
/// ```
///
/// Distinct from [`conventional_remote_path`] (the `worktrees/` tree,
/// for per-branch worktrees). A repo root must live OUTSIDE the
/// worktrees tree so it isn't mistaken for a disposable worktree (the
/// divergent-copy bug). Same sanitisation + `~/`-prefix contract as
/// [`conventional_remote_path`].
pub fn conventional_remote_root_path(project_name: &str) -> PathBuf {
    conventional_remote_root_path_keyed(None, project_name)
}

pub fn conventional_remote_root_path_keyed(
    project_uid: Option<&str>,
    project_name: &str,
) -> PathBuf {
    let p = project_dir_component(project_uid, project_name);
    PathBuf::from(format!("~/.codemux/projects/{p}"))
}

/// Compare two paths for filesystem identity: canonicalize both sides
/// (resolving symlinks, `.`/`..`, and macOS's `/private` prefix) and fall
/// back to a raw comparison when either side doesn't exist on disk.
///
/// Shared by `scripts.rs` (worktree-include copying) and
/// `commands/workspace.rs` (the adopt-existing worktree guard) so the
/// "same directory?" question has exactly one answer everywhere.
pub fn paths_equal(a: &Path, b: &Path) -> bool {
    match (a.canonicalize(), b.canonicalize()) {
        (Ok(ac), Ok(bc)) => ac == bc,
        _ => a == b,
    }
}

pub fn path_within(path: &Path, root: &Path) -> bool {
    path.starts_with(root)
        || match (path.canonicalize(), root.canonicalize()) {
            (Ok(path), Ok(root)) => path.starts_with(root),
            _ => false,
        }
}

pub fn expand_tilde(p: &Path) -> PathBuf {
    let s = p.to_string_lossy();
    if let Some(rest) = s.strip_prefix("~/") {
        if let Some(home) = dirs::home_dir() {
            return home.join(rest);
        }
    }
    PathBuf::from(s.as_ref())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_slash_and_dot_in_branch() {
        let p = conventional_remote_path("my-proj", "feature/login-bug");
        assert_eq!(
            p.to_string_lossy(),
            "~/.codemux/worktrees/my-proj/feature-login-bug",
        );
    }

    #[test]
    fn defaults_empty_inputs() {
        let p = conventional_remote_path("", "");
        assert_eq!(
            p.to_string_lossy(),
            "~/.codemux/worktrees/workspace/main",
        );
    }

    #[test]
    fn dot_segments_cannot_escape_the_workspace_directory() {
        for segment in [".", "..", "--..--"] {
            assert_eq!(
                conventional_remote_path(segment, segment),
                PathBuf::from("~/.codemux/worktrees/workspace/main"),
            );
            assert_eq!(
                conventional_remote_root_path(segment),
                PathBuf::from("~/.codemux/projects/workspace"),
            );
        }
    }

    #[test]
    fn preserves_alphanumerics_and_underscore() {
        let p = conventional_remote_path("a_b.c-d", "x_y.z-1");
        assert_eq!(
            p.to_string_lossy(),
            "~/.codemux/worktrees/a_b.c-d/x_y.z-1",
        );
    }

    #[test]
    fn uid_keyed_path_disambiguates_same_basename() {
        let a = conventional_remote_path_keyed(
            Some("11111111-2222-3333-4444-555555555555"),
            "api",
            "main",
        );
        let b = conventional_remote_path_keyed(
            Some("99999999-8888-7777-6666-555555555555"),
            "api",
            "main",
        );
        assert_ne!(a, b, "same basename + different uid must not collide");
        assert_eq!(a.to_string_lossy(), "~/.codemux/worktrees/api-11111111/main");
        assert_eq!(
            conventional_remote_root_path_keyed(
                Some("11111111-2222-3333-4444-555555555555"),
                "api",
            )
            .to_string_lossy(),
            "~/.codemux/projects/api-11111111",
        );
    }

    #[test]
    fn none_uid_reproduces_legacy_basename_layout() {
        assert_eq!(
            conventional_remote_path_keyed(None, "my-proj", "feature/x").to_string_lossy(),
            conventional_remote_path("my-proj", "feature/x").to_string_lossy(),
        );
        assert_eq!(
            conventional_remote_path_keyed(None, "my-proj", "feature/x").to_string_lossy(),
            "~/.codemux/worktrees/my-proj/feature-x",
        );
    }

    #[test]
    fn none_uid_reproduces_legacy_root_layout() {
        assert_eq!(
            conventional_remote_root_path_keyed(None, "my-proj").to_string_lossy(),
            conventional_remote_root_path("my-proj").to_string_lossy(),
        );
        assert_eq!(
            conventional_remote_root_path_keyed(None, "my-proj").to_string_lossy(),
            "~/.codemux/projects/my-proj",
        );
    }

    #[test]
    fn root_path_lives_under_projects_not_worktrees() {
        assert_eq!(
            conventional_remote_root_path("passpage").to_string_lossy(),
            "~/.codemux/projects/passpage",
        );
        assert_eq!(
            conventional_remote_root_path("my/proj").to_string_lossy(),
            "~/.codemux/projects/my-proj",
        );
        assert_eq!(
            conventional_remote_root_path("").to_string_lossy(),
            "~/.codemux/projects/workspace",
        );
    }
}
