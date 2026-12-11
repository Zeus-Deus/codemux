use codemux_lib::git::*;
use std::path::{Path, PathBuf};
use tempfile::TempDir;

// ── Helpers ──

fn run_git(path: &Path, args: &[&str]) -> String {
    let output = std::process::Command::new("git")
        .args(args)
        .current_dir(path)
        .output()
        .expect("failed to run git");
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr);
        panic!("git {:?} failed: {}", args, stderr.trim());
    }
    String::from_utf8_lossy(&output.stdout).trim_end().to_string()
}

fn create_test_repo() -> (TempDir, PathBuf) {
    let dir = TempDir::new().expect("create temp dir");
    let path = dir.path().to_path_buf();
    run_git(&path, &["init"]);
    run_git(&path, &[
        "-c", "user.name=Test",
        "-c", "user.email=test@test.com",
        "commit", "--allow-empty", "-m", "initial",
    ]);
    (dir, path)
}

fn create_test_repo_with_remote() -> (TempDir, PathBuf, PathBuf) {
    let dir = TempDir::new().expect("create temp dir");
    let remote = dir.path().join("remote.git");
    let local = dir.path().join("local");

    run_git(dir.path(), &["init", "--bare", remote.to_str().unwrap()]);
    run_git(dir.path(), &["clone", remote.to_str().unwrap(), local.to_str().unwrap()]);

    std::fs::write(local.join("init.txt"), "initial").expect("write");
    run_git(&local, &["add", "init.txt"]);
    commit(&local, "initial");
    run_git(&local, &["push"]);

    (dir, local, remote)
}

fn commit(path: &Path, msg: &str) {
    run_git(path, &[
        "-c", "user.name=Test",
        "-c", "user.email=test@test.com",
        "commit", "-m", msg,
    ]);
}

fn write_file(repo: &Path, name: &str, content: &str) {
    std::fs::write(repo.join(name), content).expect("write file");
}

fn add_and_commit(repo: &Path, name: &str, content: &str, msg: &str) {
    write_file(repo, name, content);
    run_git(repo, &["add", name]);
    commit(repo, msg);
}

// Behaviour already pinned by the `src/git.rs` unit tests (staged vs unstaged
// status, stage/unstage/commit, discard, push/pull, log ordering, branch info,
// resolve ours/theirs/continue/abort and apply_resolution) is not repeated here.

// ═══════════════════════════════════════
// git_status / stage / unstage
// ═══════════════════════════════════════

#[test]
fn status_reports_each_change_kind() {
    let (_dir, repo) = create_test_repo();
    add_and_commit(&repo, "file.txt", "line1\nline2\nline3\n", "add file");
    add_and_commit(&repo, "gone.txt", "content", "add gone");
    write_file(&repo, "file.txt", "line1\nnew-line\n");
    std::fs::remove_file(repo.join("gone.txt")).expect("delete");
    write_file(&repo, "new.txt", "content");

    let status = git_status(&repo).expect("status");
    for (path, expected) in [
        ("file.txt", FileStatus::Modified),
        ("gone.txt", FileStatus::Deleted),
        ("new.txt", FileStatus::Untracked),
    ] {
        let f = status.iter().find(|s| s.path == path).expect(path);
        assert_eq!(f.status, expected, "{path}");
        assert!(f.is_unstaged && !f.is_staged, "{path} should be unstaged only");
    }
    let modified = status.iter().find(|s| s.path == "file.txt").unwrap();
    assert!(
        modified.additions > 0 && modified.deletions > 0,
        "should have diff stats, got +{} -{}",
        modified.additions,
        modified.deletions
    );
}

#[test]
fn stage_and_unstage_are_idempotent_over_multiple_files() {
    let (_dir, repo) = create_test_repo();
    let files = ["a.txt".to_string(), "b.txt".to_string()];
    write_file(&repo, "a.txt", "a");
    write_file(&repo, "b.txt", "b");

    git_stage(&repo, &files).expect("stage 1");
    git_stage(&repo, &files).expect("stage 2 should not error");
    let status = git_status(&repo).expect("status");
    for path in &files {
        let entries: Vec<_> = status.iter().filter(|s| &s.path == path).collect();
        assert_eq!(entries.len(), 1, "{path} should appear exactly once");
        assert!(entries[0].is_staged, "{path} should be staged");
        assert_eq!(entries[0].status, FileStatus::Added, "{path}");
    }

    git_unstage(&repo, &files).expect("unstage");
    let status = git_status(&repo).expect("status");
    assert!(status.iter().all(|f| !f.is_staged), "nothing should stay staged");

    // Unstaging a tracked file with only unstaged edits must not error.
    add_and_commit(&repo, "tracked.txt", "content", "add tracked");
    write_file(&repo, "tracked.txt", "modified");
    git_unstage(&repo, &["tracked.txt".to_string()])
        .expect("unstaging an unstaged tracked file should not error");
}

#[test]
fn commit_rejects_nothing_staged_and_empty_message() {
    let (_dir, repo) = create_test_repo();
    assert!(git_commit(&repo, "nothing to commit").is_err(), "nothing staged");

    write_file(&repo, "empty-msg.txt", "content");
    git_stage(&repo, &["empty-msg.txt".to_string()]).expect("stage");
    assert!(git_commit(&repo, "").is_err(), "empty message");
}

// ═══════════════════════════════════════
// git_diff / git_diff_stat
// ═══════════════════════════════════════

#[test]
fn diff_separates_staged_and_unstaged_changes() {
    let (_dir, repo) = create_test_repo();
    add_and_commit(&repo, "sv.txt", "original\n", "add");
    add_and_commit(&repo, "clean.txt", "content", "add clean");

    write_file(&repo, "sv.txt", "staged-change\n");
    run_git(&repo, &["add", "sv.txt"]);
    write_file(&repo, "sv.txt", "unstaged-change\n");

    let staged = git_diff(&repo, "sv.txt", true).expect("staged diff");
    let unstaged = git_diff(&repo, "sv.txt", false).expect("unstaged diff");
    assert!(!staged.truncated && !unstaged.truncated);
    assert!(staged.diff.contains("-original") && staged.diff.contains("+staged-change"), "staged diff: {}", staged.diff);
    assert!(unstaged.diff.contains("-staged-change") && unstaged.diff.contains("+unstaged-change"), "unstaged diff: {}", unstaged.diff);

    let clean = git_diff(&repo, "clean.txt", false).expect("diff");
    assert!(clean.diff.is_empty(), "unchanged file should have empty diff, got: {}", clean.diff);
}

#[test]
fn diff_stat_counts_staged_and_unstaged() {
    let (_dir, repo) = create_test_repo();
    let stat = git_diff_stat(&repo).expect("diff stat");
    assert_eq!(
        (stat.staged_additions, stat.staged_deletions, stat.unstaged_additions, stat.unstaged_deletions),
        (0, 0, 0, 0),
        "clean repo"
    );

    add_and_commit(&repo, "stat.txt", "line1\nline2\nline3\n", "add stat");
    add_and_commit(&repo, "stat2.txt", "old\n", "add stat2");
    // Staged: replace 3 lines with 2. Unstaged: replace 1 line with 2.
    write_file(&repo, "stat.txt", "new1\nnew2\n");
    run_git(&repo, &["add", "stat.txt"]);
    write_file(&repo, "stat2.txt", "new\nextra\n");

    let stat = git_diff_stat(&repo).expect("diff stat");
    assert!(stat.staged_additions > 0, "staged additions: {}", stat.staged_additions);
    assert!(stat.staged_deletions > 0, "staged deletions: {}", stat.staged_deletions);
    assert!(stat.unstaged_additions > 0, "unstaged additions: {}", stat.unstaged_additions);
}

// ═══════════════════════════════════════
// push / pull / log / branch info
// ═══════════════════════════════════════

#[test]
fn push_and_pull_with_nothing_to_do_succeed() {
    let (_dir, local, _remote) = create_test_repo_with_remote();
    // Setup already pushed everything.
    git_push(&local, false).expect("push with nothing should succeed");
    git_pull(&local).expect("pull with nothing should succeed");
}

#[test]
fn log_respects_limit() {
    let (_dir, repo) = create_test_repo();
    for i in 1..=5 {
        add_and_commit(&repo, &format!("lim{i}.txt"), "c", &format!("c{i}"));
    }

    let entries = git_log(&repo, 2).expect("log with limit");
    assert_eq!(entries.len(), 2, "should respect limit=2");
    assert_eq!(entries[0].message, "c5");
    assert_eq!(entries[1].message, "c4");
    assert!(!entries[0].time_ago.is_empty(), "time_ago should not be empty");
}

// ═══════════════════════════════════════
// Worktree isolation
// ═══════════════════════════════════════

#[test]
fn worktree_status_and_log_are_isolated_from_main_checkout() {
    let (_dir, repo) = create_test_repo();
    let wt_path_str = git_create_worktree(&repo, "wt-iso", true, None, None).expect("create wt");
    let wt_path = PathBuf::from(&wt_path_str);

    write_file(&wt_path, "wt-file.txt", "wt content");
    write_file(&repo, "main-file.txt", "main content");
    let wt_status = git_status(&wt_path).expect("wt status");
    let main_status = git_status(&repo).expect("main status");
    assert!(wt_status.iter().any(|s| s.path == "wt-file.txt"), "wt should see wt-file");
    assert!(!wt_status.iter().any(|s| s.path == "main-file.txt"), "wt should not see main-file");
    assert!(main_status.iter().any(|s| s.path == "main-file.txt"), "main should see main-file");
    assert!(!main_status.iter().any(|s| s.path == "wt-file.txt"), "main should not see wt-file");

    run_git(&wt_path, &["add", "wt-file.txt"]);
    commit(&wt_path, "wt-only-commit");
    let main_log = git_log(&repo, 10).expect("main log");
    assert!(
        !main_log.iter().any(|e| e.message == "wt-only-commit"),
        "main log should not contain worktree's commit"
    );
    let wt_log = git_log(&wt_path, 10).expect("wt log");
    assert!(wt_log.iter().any(|e| e.message == "wt-only-commit"));

    git_remove_worktree(Path::new(&wt_path_str), Some("wt-iso"), true).expect("cleanup");
}

// ═══════════════════════════════════════
// Merge conflict tests
// ═══════════════════════════════════════

/// Creates a conflict scenario: main and conflict-branch both modify the same file.
fn create_conflict_scenario(dir: &TempDir) -> PathBuf {
    let repo = dir.path().to_path_buf();
    run_git(&repo, &["init"]);
    // Initial commit with base content
    add_and_commit(&repo, "conflict.txt", "base content\n", "base");

    // Create branch and modify
    run_git(&repo, &["checkout", "-b", "conflict-branch"]);
    write_file(&repo, "conflict.txt", "branch change\n");
    run_git(&repo, &["add", "conflict.txt"]);
    commit(&repo, "branch change");

    // Back to main/master and make conflicting change
    run_git(&repo, &["checkout", "-"]);

    write_file(&repo, "conflict.txt", "main change\n");
    run_git(&repo, &["add", "conflict.txt"]);
    commit(&repo, "main change");

    repo
}

/// Starts a merge of `conflict-branch` that stops on the conflict.
fn start_conflicting_merge(repo: &Path) {
    let output = std::process::Command::new("git")
        .args(["merge", "conflict-branch", "--no-edit"])
        .current_dir(repo)
        .output()
        .expect("run merge");
    assert!(!output.status.success(), "merge should fail due to conflict");
}

#[test]
fn status_and_merge_state_report_conflict_during_merge() {
    let dir = TempDir::new().expect("temp dir");
    let repo = create_conflict_scenario(&dir);
    start_conflicting_merge(&repo);

    let status = git_status(&repo).expect("status");
    let conflicted: Vec<_> = status.iter().filter(|f| f.status == FileStatus::Conflicted).collect();
    assert_eq!(conflicted.len(), 1, "should have 1 conflicted file");
    assert_eq!(conflicted[0].path, "conflict.txt");
    assert_eq!(conflicted[0].conflict_type.as_deref(), Some("both_modified"));
    assert!(!conflicted[0].is_staged);
    assert!(!conflicted[0].is_unstaged);

    let state = get_merge_state(&repo).expect("merge state");
    assert!(state.is_merging, "should detect merge in progress");
    assert!(!state.is_rebasing);
    assert!(state.merge_head.is_some(), "should have MERGE_HEAD");
    assert!(!state.conflicted_files.is_empty(), "should have conflicted files");
}

#[test]
fn check_conflicts_detects_conflicts() {
    let dir = TempDir::new().expect("temp dir");
    let repo = create_conflict_scenario(&dir);

    let result = check_merge_conflicts(&repo, "conflict-branch").expect("check");
    assert!(result.has_conflicts, "should detect conflicts");
    let paths: Vec<&str> = result.conflicting_files.iter().map(|f| f.path.as_str()).collect();
    assert_eq!(paths, ["conflict.txt"]);

    // The dry run must leave the repo clean and out of merge state.
    assert!(git_status(&repo).expect("status after check").is_empty(), "repo should be clean after dry-run check");
    assert!(!get_merge_state(&repo).expect("state after check").is_merging, "should not be merging after dry-run");
}

#[test]
fn check_conflicts_clean_merge() {
    let dir = TempDir::new().expect("temp dir");
    let repo = dir.path().to_path_buf();
    run_git(&repo, &["init"]);
    write_file(&repo, "base.txt", "base\n");
    run_git(&repo, &["add", "base.txt"]);
    run_git(&repo, &[
        "-c", "user.name=Test", "-c", "user.email=test@test.com",
        "commit", "-m", "base",
    ]);

    // Create branch with non-conflicting change
    run_git(&repo, &["checkout", "-b", "clean-branch"]);
    write_file(&repo, "new-file.txt", "new content\n");
    run_git(&repo, &["add", "new-file.txt"]);
    commit(&repo, "add new file");
    run_git(&repo, &["checkout", "-"]);

    let result = check_merge_conflicts(&repo, "clean-branch").expect("check");
    assert!(!result.has_conflicts, "should not have conflicts");
    assert!(result.conflicting_files.is_empty());

    // Repo should be clean
    let status = git_status(&repo).expect("status");
    assert!(status.is_empty(), "repo should be clean after dry-run");
}

#[test]
fn check_conflicts_dirty_tree_errors() {
    let (_dir, repo) = create_test_repo();
    write_file(&repo, "dirty.txt", "uncommitted");

    let result = check_merge_conflicts(&repo, "some-branch");
    assert!(result.is_err(), "should refuse on dirty tree");
    let err = result.unwrap_err();
    assert!(err.contains("uncommitted"), "error should mention uncommitted changes: {}", err);
}

// ═══════════════════════════════════════
// Resolver branch tests
// ═══════════════════════════════════════

#[test]
fn create_resolver_branch_checks_out_named_temp_branch_without_moving_original() {
    let dir = TempDir::new().expect("temp dir");
    let repo = create_conflict_scenario(&dir);
    let original_head = run_git(&repo, &["rev-parse", "HEAD"]);

    let info = create_resolver_branch(&repo, "conflict-branch").expect("create resolver branch");

    assert!(info.temp_branch.starts_with("bot/resolve-"), "branch name should start with bot/resolve-: {}", info.temp_branch);
    assert!(info.temp_branch.contains("-into-"), "branch name should contain -into-: {}", info.temp_branch);
    assert_eq!(run_git(&repo, &["branch", "--show-current"]), info.temp_branch);
    assert!(info.conflicting_files.iter().any(|f| f.path == "conflict.txt"));
    assert_eq!(
        run_git(&repo, &["rev-parse", &info.original_branch]),
        original_head,
        "original branch should not have moved"
    );
}

#[test]
fn abort_resolution_cleans_up() {
    let dir = TempDir::new().expect("temp dir");
    let repo = create_conflict_scenario(&dir);

    let info = create_resolver_branch(&repo, "conflict-branch").expect("create");

    abort_resolution(&repo, &info.temp_branch, &info.original_branch).expect("abort");

    // Should be back on original branch
    let current = run_git(&repo, &["branch", "--show-current"]);
    assert_eq!(current, info.original_branch);

    // Temp branch should be deleted
    let branches = run_git(&repo, &["branch"]);
    assert!(!branches.contains(&info.temp_branch), "temp branch should be deleted");

    // Repo should be clean
    let status = git_status(&repo).expect("status");
    assert!(status.is_empty(), "should be clean after abort");
}

// ── Base Branch Diff Tests ──

/// Get the default branch name for a test repo (handles main vs master).
fn default_branch(path: &Path) -> String {
    let output = run_git(path, &["branch", "--format=%(refname:short)"]);
    let first = output.lines().next().unwrap_or("master");
    first.trim().to_string()
}

#[test]
fn base_branch_diff_shows_added_modified_deleted() {
    let (_dir, local, _remote) = create_test_repo_with_remote();
    let base = default_branch(&local);

    // Create feature branch
    run_git(&local, &["checkout", "-b", "feature"]);

    // Add a new file
    std::fs::write(local.join("new.txt"), "new content\n").unwrap();
    run_git(&local, &["add", "new.txt"]);

    // Modify existing file
    std::fs::write(local.join("init.txt"), "modified\n").unwrap();
    run_git(&local, &["add", "init.txt"]);

    commit(&local, "feature changes");

    let result = git_diff_base_branch(&local, &base).expect("diff base branch");
    assert!(!result.merge_base_commit.is_empty());
    assert!(result.files.iter().any(|f| f.path == "new.txt" && f.status == FileStatus::Added));
    assert!(result.files.iter().any(|f| f.path == "init.txt" && f.status == FileStatus::Modified));

    // Check line counts are populated
    let new_file = result.files.iter().find(|f| f.path == "new.txt").unwrap();
    assert!(new_file.additions > 0);
}

#[test]
fn base_branch_diff_without_changes_returns_empty() {
    let (_dir, local, _remote) = create_test_repo_with_remote();
    let base = default_branch(&local);
    let on_base = git_diff_base_branch(&local, &base).expect("diff on base");
    assert!(on_base.files.is_empty());

    run_git(&local, &["checkout", "-b", "feature"]);
    let on_feature = git_diff_base_branch(&local, &base).expect("diff on feature");
    assert!(on_feature.files.is_empty());
}

#[test]
fn base_branch_diff_diverged_branches() {
    let (_dir, local, _remote) = create_test_repo_with_remote();
    let base = default_branch(&local);

    run_git(&local, &["checkout", "-b", "feature"]);
    std::fs::write(local.join("feature.txt"), "feature work").unwrap();
    run_git(&local, &["add", "feature.txt"]);
    commit(&local, "feature commit");

    run_git(&local, &["checkout", &base]);
    std::fs::write(local.join("main_only.txt"), "main work").unwrap();
    run_git(&local, &["add", "main_only.txt"]);
    commit(&local, "main commit");
    run_git(&local, &["push"]);

    run_git(&local, &["checkout", "feature"]);
    let result = git_diff_base_branch(&local, &base).expect("diff");
    assert_eq!(result.files.len(), 1);
    assert_eq!(result.files[0].path, "feature.txt");
    assert_eq!(result.files[0].status, FileStatus::Added);
}

#[test]
fn base_branch_file_diff_returns_content() {
    let (_dir, local, _remote) = create_test_repo_with_remote();
    let base = default_branch(&local);
    run_git(&local, &["checkout", "-b", "feature"]);

    std::fs::write(local.join("init.txt"), "changed content\n").unwrap();
    run_git(&local, &["add", "init.txt"]);
    commit(&local, "modify file");

    let result = git_diff_base_branch_file(&local, &base, "init.txt").expect("file diff");
    assert!(!result.truncated);
    let diff = result.diff;
    assert!(!diff.is_empty());
    assert!(diff.contains("changed content"));
}

#[test]
fn default_branch_detection_with_and_without_origin() {
    let (_dir, local, _remote) = create_test_repo_with_remote();
    let (_dir2, repo) = create_test_repo();
    for path in [&local, &repo] {
        let branch = git_default_branch(path).expect("default branch");
        assert!(branch == "main" || branch == "master", "{}: {branch}", path.display());
    }
}

#[test]
fn base_branch_diff_nonexistent_branch_errors() {
    let (_dir, local, _remote) = create_test_repo_with_remote();
    let result = git_diff_base_branch(&local, "nonexistent-branch-xyz");
    assert!(result.is_err());
}
