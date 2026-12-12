use codemux_lib::github::*;

// ═══════════════════════════════════════
// Parsing tests (always run, no gh CLI needed). Checks, inline comments and
// minimal PR payloads are covered by the `src/github.rs` unit tests.
// ═══════════════════════════════════════

#[test]
fn parse_pr_with_all_fields() {
    let json = r#"{
        "number": 42,
        "url": "https://github.com/owner/repo/pull/42",
        "state": "OPEN",
        "title": "Add authentication",
        "headRefName": "feature/auth",
        "baseRefName": "main",
        "isDraft": false,
        "mergeable": "MERGEABLE",
        "additions": 150,
        "deletions": 23,
        "reviewDecision": "APPROVED",
        "updatedAt": "2026-03-20T10:30:00Z"
    }"#;
    let pr: PullRequestInfo = serde_json::from_str(json).unwrap();
    assert_eq!(pr.number, 42);
    assert_eq!(pr.url, "https://github.com/owner/repo/pull/42");
    assert_eq!(pr.state, "OPEN");
    assert_eq!(pr.title, "Add authentication");
    assert_eq!(pr.head_branch.as_deref(), Some("feature/auth"));
    assert_eq!(pr.base_branch.as_deref(), Some("main"));
    assert!(!pr.is_draft);
    assert_eq!(pr.mergeable.as_deref(), Some("MERGEABLE"));
    assert_eq!(pr.additions, Some(150));
    assert_eq!(pr.deletions, Some(23));
    assert_eq!(pr.review_decision.as_deref(), Some("APPROVED"));
    assert_eq!(pr.updated_at.as_deref(), Some("2026-03-20T10:30:00Z"));
}

#[test]
fn parse_pr_with_null_optionals() {
    let json = r#"{
        "number": 10,
        "url": "https://github.com/u/r/pull/10",
        "state": "OPEN",
        "title": "Fix bug",
        "headRefName": null,
        "baseRefName": null,
        "isDraft": true,
        "mergeable": null,
        "additions": null,
        "deletions": null,
        "reviewDecision": null,
        "updatedAt": null
    }"#;
    let pr: PullRequestInfo = serde_json::from_str(json).unwrap();
    assert_eq!(pr.number, 10);
    assert!(pr.is_draft);
    assert!(pr.head_branch.is_none());
    assert!(pr.base_branch.is_none());
    assert!(pr.mergeable.is_none());
    assert!(pr.additions.is_none());
    assert!(pr.deletions.is_none());
    assert!(pr.review_decision.is_none());
    assert!(pr.updated_at.is_none());
}

// ═══════════════════════════════════════
// Integration tests (need real gh CLI)
// These are #[ignore] by default — run with:
//   cargo test --manifest-path src-tauri/Cargo.toml -- --include-ignored
// ═══════════════════════════════════════

#[test]
#[ignore]
fn gh_status_returns_valid_enum() {
    let status = check_gh_status();
    match &status {
        GhStatus::NotInstalled => println!("gh not installed"),
        GhStatus::NotAuthenticated => println!("gh not authenticated"),
        GhStatus::Authenticated { username } => {
            println!("authenticated as {}", username);
            assert!(!username.is_empty());
        }
    }
}

#[test]
#[ignore]
fn gh_available_returns_bool() {
    let available = gh_available();
    // Should not panic, just return true or false
    println!("gh available: {}", available);
}

#[test]
#[ignore]
fn provider_detection_runs_against_a_real_checkout() {
    // Run against the codemux repo root
    let repo_root = std::env::current_dir().expect("cwd");
    let detected = codemux_lib::git_provider::detect_provider(&repo_root);
    // This test assumes we're in the codemux repo
    println!("detected provider: {detected:?}");
}

#[test]
#[ignore]
fn get_branch_pr_returns_option() {
    let repo_root = std::env::current_dir().expect("cwd");
    let result = get_branch_pr(&repo_root);
    match result {
        Ok(Some(pr)) => {
            println!("PR #{}: {}", pr.number, pr.title);
            assert!(pr.number > 0);
            assert!(!pr.url.is_empty());
        }
        Ok(None) => println!("No PR for current branch"),
        Err(e) => println!("Error (acceptable if not a GH repo): {}", e),
    }
}

#[test]
#[ignore]
fn get_pr_checks_returns_vec() {
    let repo_root = std::env::current_dir().expect("cwd");
    let result = get_pr_checks(&repo_root, None);
    match result {
        Ok(checks) => {
            println!("{} checks found", checks.len());
            for c in &checks {
                println!("  {} - {}", c.name, c.status);
            }
        }
        Err(e) => println!("Error (acceptable): {}", e),
    }
}

#[test]
#[ignore]
fn get_pr_review_comments_returns_vec() {
    let repo_root = std::env::current_dir().expect("cwd");
    let result = get_pr_review_comments(&repo_root, None);
    match result {
        Ok(reviews) => {
            println!("{} reviews found", reviews.len());
            for r in &reviews {
                println!("  {} - {} - {}", r.author, r.state, r.body.chars().take(50).collect::<String>());
            }
        }
        Err(e) => println!("Error (acceptable): {}", e),
    }
}

#[test]
#[ignore]
fn get_pr_inline_comments_returns_vec() {
    let repo_root = std::env::current_dir().expect("cwd");
    // Need a PR number — try to get one
    if let Ok(Some(pr)) = get_branch_pr(&repo_root) {
        let result = get_pr_inline_comments(&repo_root, pr.number);
        match result {
            Ok(comments) => {
                println!("{} inline comments found", comments.len());
                for c in &comments {
                    println!("  {}:{:?} by {} - {}", c.path, c.line, c.author, c.body.chars().take(50).collect::<String>());
                }
            }
            Err(e) => println!("Error (acceptable): {}", e),
        }
    } else {
        println!("No PR for current branch, skipping");
    }
}

