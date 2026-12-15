use crate::git_provider::{self, Operation, SourceControlProvider};
use crate::github::{
    CheckInfo, GitHubIssue, InlineReviewComment, LinkedIssue,
    PullRequestInfo,
};
use crate::state::AppStateStore;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use tauri::State;

// Every command here resolves a provider and shells out via
// `Command::new("gh")` / `Command::new("git")`. They MUST run on Tokio's
// blocking pool: a sync `#[tauri::command]` runs on the GTK main thread,
// and any wedged subprocess freezes the whole UI hard enough that even
// window-close requests can't be processed. The fix is uniform — async
// command + `spawn_blocking`. Frontend `invoke()` returns a Promise
// either way.
//
// The command *names* stay GitHub-shaped (they are the stable Tauri
// boundary), but the implementations go through the provider registry so
// a second product only has to add an adapter. Data commands use the
// advisory resolution deliberately: see `git_provider::registry`.

fn provider_at(path: &str) -> Arc<dyn SourceControlProvider> {
    git_provider::provider_for_path_or_default(Path::new(path))
}

fn provider_for(path: &str, op: Operation) -> Result<Arc<dyn SourceControlProvider>, String> {
    let provider = provider_at(path);
    check_operation(provider.as_ref(), op)?;
    Ok(provider)
}

pub(crate) fn check_operation(
    provider: &dyn SourceControlProvider,
    op: Operation,
) -> Result<(), String> {
    if provider.operations().allows(op) {
        return Ok(());
    }
    Err(format!(
        "{} does not declare this operation — Codemux cannot {} here. \
         Open it in the browser instead.",
        provider.kind().display_name(),
        op.describe(),
    ))
}

fn verdict_operation(event: &str) -> Operation {
    match event {
        "approve" => Operation::Approve,
        "request-changes" => Operation::RequestChanges,
        _ => Operation::Comment,
    }
}

pub(crate) fn require_review_body(event: &str, body: &str) -> Result<(), String> {
    if !body.trim().is_empty() || event == "approve" {
        return Ok(());
    }
    Err(match event {
        "request-changes" => {
            "Requesting changes needs a message saying what has to change.".to_string()
        }
        _ => "A comment review needs a message.".to_string(),
    })
}

#[tauri::command]
pub async fn check_github_repo(path: String) -> bool {
    // 10s timeout retained because this is the specific freeze the user hit
    // (sync `git remote -v` on the GTK main thread, May 2026). On wedged
    // git, falling back to "no integration" is acceptable; the perfect
    // answer is not worth a permanently pinned IPC.
    let path_buf = PathBuf::from(path);
    match tokio::time::timeout(
        std::time::Duration::from_secs(10),
        tokio::task::spawn_blocking(move || {
            git_provider::repo_has_supported_provider(&path_buf)
        }),
    )
    .await
    {
        Ok(Ok(v)) => v,
        _ => false,
    }
}

#[tauri::command]
pub async fn get_branch_pull_request(path: String) -> Result<Option<PullRequestInfo>, String> {
    tokio::task::spawn_blocking(move || provider_for(&path, Operation::ListRead)?.branch_pull_request(Path::new(&path)))
        .await
        .map_err(|e| format!("get_branch_pull_request task join failed: {e}"))?
}

#[tauri::command]
pub async fn create_pull_request(
    state: State<'_, AppStateStore>,
    path: String,
    title: String,
    body: String,
    base: Option<String>,
    draft: bool,
) -> Result<PullRequestInfo, String> {
    run_pr_mutation(&state, path, "create_pull_request", move |path| {
        provider_for(&path, Operation::Comment)?.create_pull_request(
            Path::new(&path),
            &title,
            &body,
            base.as_deref(),
            draft,
        )
    })
    .await
}

#[tauri::command]
pub async fn list_pull_requests(path: String, state: String) -> Result<Vec<PullRequestInfo>, String> {
    tokio::task::spawn_blocking(move || {
        if git_provider::has_no_remote(Path::new(&path)) {
            return Ok(Vec::new());
        }
        provider_for(&path, Operation::ListRead)?.list_pull_requests(Path::new(&path), &state)
    })
    .await
    .map_err(|e| format!("list_pull_requests task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_github_pr_by_path(
    path: String,
    pr_number: u32,
) -> Result<PullRequestInfo, String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ListRead)?.get_pull_request(Path::new(&path), pr_number)
    })
    .await
    .map_err(|e| format!("get_github_pr_by_path task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_github_pr_diff_by_path(
    path: String,
    pr_number: u32,
    full: bool,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ListRead)?.pull_request_diff(Path::new(&path), pr_number, full)
    })
    .await
    .map_err(|e| format!("get_github_pr_diff_by_path task join failed: {e}"))?
}

#[tauri::command]
pub async fn list_incoming_prs(
    path: String,
    base_branch: String,
) -> Result<Vec<crate::github::IncomingPrItem>, String> {
    // Run the blocking `gh pr list` shell-out on the blocking pool so it
    // never holds up the IPC runtime. On a repo with thousands of PRs
    // the call can take several seconds; a sync `#[tauri::command]`
    // would pin a runtime thread for that whole duration and was the
    // root cause of the Review-tab freeze the user reported.
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ListRead)?.list_incoming_pull_requests(Path::new(&path), &base_branch)
    })
    .await
    .map_err(|e| format!("list_incoming_prs task join failed: {e}"))?
}

#[tauri::command]
pub async fn list_prs_overview(path: String) -> Result<crate::github::PrsOverview, String> {
    tokio::task::spawn_blocking(move || {
        if git_provider::has_no_remote(Path::new(&path)) {
            return Ok(crate::github::PrsOverview {
                viewer: None,
                items: Vec::new(),
                local_only: true,
            });
        }
        provider_for(&path, Operation::ListRead)?.pull_requests_overview(Path::new(&path))
    })
    .await
    .map_err(|e| format!("list_prs_overview task join failed: {e}"))?
}

#[tauri::command]
pub async fn refresh_github_read_cache(
    state: State<'_, AppStateStore>,
    path: String,
) -> Result<(), String> {
    run_pr_mutation(&state, path, "refresh_github_read_cache", move |path| {
        let provider = provider_for(&path, Operation::ListRead)?;
        if provider.kind() == git_provider::ProviderKind::GitHub {
            crate::github_budget::invalidate_read_cache(Path::new(&path))?;
            crate::github::invalidate_github_reads();
        }
        Ok(())
    })
    .await
}

/// The slow half of the same rows: CI rollup and line counts by number.
///
/// Gated on `ChecksStatus` rather than `ListRead`: a host that can list
/// pull requests but has not declared check status has nothing to say
/// here, and should say so instead of shelling out.
#[tauri::command]
pub async fn list_prs_overview_stats(
    path: String,
) -> Result<Vec<crate::github::PrOverviewStats>, String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ChecksStatus)?
            .pull_requests_overview_stats(Path::new(&path))
    })
    .await
    .map_err(|e| format!("list_prs_overview_stats task join failed: {e}"))?
}

#[tauri::command]
pub async fn github_rate_limit(path: String) -> Result<crate::github::GhRateLimit, String> {
    tokio::task::spawn_blocking(move || crate::github::rate_limit(Path::new(&path)))
        .await
        .map_err(|e| format!("github_rate_limit task join failed: {e}"))?
}

#[tauri::command]
pub async fn merge_pull_request(
    state: State<'_, AppStateStore>,
    path: String,
    pr_number: u32,
    method: String,
    delete_branch: Option<bool>,
    commit_title: Option<String>,
    commit_body: Option<String>,
) -> Result<(), String> {
    let delete_branch = delete_branch.unwrap_or(true);
    run_pr_mutation(&state, path, "merge_pull_request", move |path| {
        provider_for(&path, Operation::MergeWithStrategies)?.merge_pull_request(
            Path::new(&path),
            pr_number,
            &method,
            delete_branch,
            commit_title.as_deref(),
            commit_body.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn close_pull_request(
    state: State<'_, AppStateStore>,
    path: String,
    pr_number: u32,
) -> Result<(), String> {
    run_pr_mutation(&state, path, "close_pull_request", move |path| {
        provider_for(&path, Operation::DraftReadyCloseReopen)?.close_pull_request(Path::new(&path), pr_number)
    })
    .await
}

#[tauri::command]
pub async fn reopen_pull_request(
    state: State<'_, AppStateStore>,
    path: String,
    pr_number: u32,
) -> Result<(), String> {
    run_pr_mutation(&state, path, "reopen_pull_request", move |path| {
        provider_for(&path, Operation::DraftReadyCloseReopen)?.reopen_pull_request(Path::new(&path), pr_number)
    })
    .await
}

#[tauri::command]
pub async fn set_pr_ready(
    state: State<'_, AppStateStore>,
    path: String,
    pr_number: u32,
    ready: bool,
) -> Result<(), String> {
    run_pr_mutation(&state, path, "set_pr_ready", move |path| {
        provider_for(&path, Operation::DraftReadyCloseReopen)?.set_pull_request_ready(Path::new(&path), pr_number, ready)
    })
    .await
}

#[tauri::command]
pub async fn update_pull_request(
    state: State<'_, AppStateStore>,
    path: String,
    pr_number: u32,
    title: Option<String>,
    body: Option<String>,
) -> Result<(), String> {
    run_pr_mutation(&state, path, "update_pull_request", move |path| {
        provider_for(&path, Operation::Comment)?.update_pull_request(
            Path::new(&path),
            pr_number,
            title.as_deref(),
            body.as_deref(),
        )
    })
    .await
}

#[tauri::command]
pub async fn request_pr_review(
    path: String,
    pr_number: u32,
    reviewer: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::Comment)?.request_pull_request_review(Path::new(&path), pr_number, &reviewer)
    })
    .await
    .map_err(|e| format!("request_pr_review task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_check_log_excerpt(
    path: String,
    pr_number: u32,
    check_name: String,
) -> Result<String, String> {
    let excerpt = tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ChecksStatus)?.check_log_excerpt(Path::new(&path), pr_number, &check_name)
    })
    .await
    .map_err(|e| format!("get_check_log_excerpt task join failed: {e}"))?;
    Ok(excerpt.unwrap_or_default())
}

#[tauri::command]
pub async fn get_pull_request_checks(
    path: String,
    pr_number: Option<u32>,
) -> Result<Vec<CheckInfo>, String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ChecksStatus)?.pull_request_checks(Path::new(&path), pr_number)
    })
    .await
    .map_err(|e| format!("get_pull_request_checks task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_pr_review_comments(
    path: String,
    pr_number: Option<u32>,
) -> Result<Vec<crate::github::ReviewComment>, String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ListRead)?.pull_request_review_comments(Path::new(&path), pr_number)
    })
    .await
    .map_err(|e| format!("get_pr_review_comments task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_pr_inline_comments(path: String, pr_number: u32) -> Result<Vec<InlineReviewComment>, String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ListRead)?.pull_request_inline_comments(Path::new(&path), pr_number)
    })
    .await
    .map_err(|e| format!("get_pr_inline_comments task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_pr_review_threads(
    path: String,
    pr_number: u32,
) -> Result<Vec<crate::github::PrReviewThread>, String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ListRead)?.pull_request_review_threads(Path::new(&path), pr_number)
    })
    .await
    .map_err(|e| format!("get_pr_review_threads task join failed: {e}"))?
}

#[tauri::command]
pub async fn reply_to_pr_thread(
    path: String,
    pr_number: u32,
    thread_id: String,
    root_comment_id: Option<u64>,
    body: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ThreadReply)?.reply_to_review_thread(
            Path::new(&path),
            pr_number,
            &thread_id,
            root_comment_id,
            &body,
        )
    })
    .await
    .map_err(|e| format!("reply_to_pr_thread task join failed: {e}"))?
}

#[tauri::command]
pub async fn set_pr_thread_resolved(
    path: String,
    pr_number: u32,
    thread_id: String,
    resolved: bool,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::ThreadResolve)?.set_review_thread_resolved(
            Path::new(&path),
            pr_number,
            &thread_id,
            resolved,
        )
    })
    .await
    .map_err(|e| format!("set_pr_thread_resolved task join failed: {e}"))?
}

#[tauri::command]
pub async fn submit_pr_review(path: String, pr_number: u32, event: String, body: String) -> Result<(), String> {
    require_review_body(&event, &body)?;
    tokio::task::spawn_blocking(move || {
        provider_for(&path, verdict_operation(&event))?.submit_pull_request_review(Path::new(&path), pr_number, &event, &body)
    })
    .await
    .map_err(|e| format!("submit_pr_review task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_pr_review_diff(
    path: String,
    pr_number: u32,
    expected_head_sha: Option<String>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let provider = provider_for(&path, Operation::ListRead)?;
        if provider.kind() == git_provider::ProviderKind::GitHub {
            crate::github::get_pr_review_diff_for_head(
                Path::new(&path),
                pr_number,
                expected_head_sha.as_deref(),
            )
        } else {
            provider.pull_request_review_diff(Path::new(&path), pr_number)
        }
    })
    .await
    .map_err(|e| format!("get_pr_review_diff task join failed: {e}"))?
}

#[tauri::command]
pub async fn add_pr_inline_comment(
    path: String,
    pr_number: u32,
    comment: crate::github::PrDraftComment,
    commit_id: String,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        provider_for(&path, Operation::LineComments)?.add_inline_comment(Path::new(&path), pr_number, &comment, &commit_id)
    })
    .await
    .map_err(|e| format!("add_pr_inline_comment task join failed: {e}"))?
}

#[tauri::command]
pub async fn submit_pr_review_with_comments(
    path: String,
    pr_number: u32,
    event: String,
    body: String,
    comments: Vec<crate::github::PrDraftComment>,
    commit_id: String,
) -> Result<(), String> {
    require_review_body(&event, &body)?;
    tokio::task::spawn_blocking(move || {
        let provider = provider_for(&path, verdict_operation(&event))?;
        if !comments.is_empty() && !provider.operations().allows(Operation::LineComments) {
            provider_for(&path, Operation::LineComments)?;
        }
        provider.submit_review_with_comments(
            Path::new(&path),
            pr_number,
            &event,
            &body,
            &comments,
            &commit_id,
        )
    })
    .await
    .map_err(|e| format!("submit_pr_review_with_comments task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_pr_timeline(
    path: String,
    pr_number: u32,
) -> Result<Vec<crate::github::PrTimelineEvent>, String> {
    tokio::task::spawn_blocking(move || {
        let mut events =
            provider_for(&path, Operation::Timeline)?.pull_request_timeline(Path::new(&path), pr_number)?;
        events.sort_by(|a, b| a.created_at.cmp(&b.created_at));
        Ok(events)
    })
    .await
    .map_err(|e| format!("get_pr_timeline task join failed: {e}"))?
}

#[tauri::command]
pub async fn list_github_issues(
    state: State<'_, AppStateStore>,
    workspace_id: String,
    search: Option<String>,
) -> Result<Vec<GitHubIssue>, String> {
    let cwd = resolve_workspace_cwd(&state, &workspace_id)?;
    tokio::task::spawn_blocking(move || {
        provider_at(&cwd).list_issues(Path::new(&cwd), search.as_deref())
    })
    .await
    .map_err(|e| format!("list_github_issues task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_github_issue(
    state: State<'_, AppStateStore>,
    workspace_id: String,
    issue_number: u64,
) -> Result<GitHubIssue, String> {
    let cwd = resolve_workspace_cwd(&state, &workspace_id)?;
    tokio::task::spawn_blocking(move || {
        provider_at(&cwd).get_issue(Path::new(&cwd), issue_number)
    })
    .await
    .map_err(|e| format!("get_github_issue task join failed: {e}"))?
}

#[tauri::command]
pub async fn link_workspace_issue<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
    issue_number: u64,
) -> Result<(), String> {
    let cwd = resolve_workspace_cwd(&state, &workspace_id)?;
    let issue = tokio::task::spawn_blocking(move || {
        provider_at(&cwd).get_issue_fresh(Path::new(&cwd), issue_number)
    })
    .await
    .map_err(|e| format!("link_workspace_issue task join failed: {e}"))??;
    let linked = LinkedIssue {
        number: issue.number,
        title: issue.title,
        state: issue.state,
        labels: issue.labels,
    };
    state.link_workspace_issue(&workspace_id, linked);
    crate::state::emit_app_state(&app);
    Ok(())
}

async fn refresh_workspace_pr_with_lookup(
    state: &AppStateStore,
    workspace_id: &str,
    lookup: impl FnOnce(
            String,
        ) -> Result<
            (
                Option<String>,
                Result<Vec<crate::github::SourcedPr>, String>,
            ),
            String,
        > + Send
        + 'static,
) -> Result<bool, String> {
    let target = state.begin_workspace_pr_refresh(workspace_id)?;
    let cwd = target.cwd.clone();
    let (provider_kind, result) = tokio::task::spawn_blocking(move || lookup(cwd))
        .await
        .map_err(|e| format!("refresh_workspace_pr task join failed: {e}"))??;
    state.update_workspace_provider_kind(workspace_id, provider_kind);
    Ok(state.publish_workspace_pr_lookup(&target, crate::github::workspace_prs_outcome(result)))
}

/// Revoke pre-mutation and during-mutation answers without touching unrelated
/// projects. Tauri injects state; this adds no request/wire fields.
async fn run_pr_mutation<T: Send + 'static>(
    state: &AppStateStore,
    path: String,
    task: &str,
    mutate: impl FnOnce(String) -> Result<T, String> + Send + 'static,
) -> Result<T, String> {
    let scope = state.invalidate_workspace_pr_lookups_for_path(&path);
    let result = tokio::task::spawn_blocking(move || mutate(path))
        .await
        .map_err(|e| format!("{task} task join failed: {e}"))?;
    if result.is_ok() {
        state.invalidate_workspace_pr_lookups_for_scope(&scope);
    }
    result
}

#[tauri::command]
pub async fn refresh_workspace_pr<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    state: State<'_, AppStateStore>,
    workspace_id: String,
) -> Result<(), String> {
    refresh_workspace_pr_with_lookup(&state, &workspace_id, move |cwd_for_pr| {
        let detected = git_provider::detect_provider(Path::new(&cwd_for_pr));
        let provider = git_provider::provider_for_detection_or_default(&detected);
        if provider.kind() == git_provider::ProviderKind::GitHub {
            crate::github_budget::invalidate_read_cache(Path::new(&cwd_for_pr))?;
            crate::github::invalidate_github_reads();
        }
        let lookup = provider.workspace_pull_requests(Path::new(&cwd_for_pr));
        Ok((git_provider::provider_kind_field(&detected), lookup))
    })
    .await?;
    crate::state::emit_app_state(&app);
    Ok(())
}

#[tauri::command]
pub async fn list_github_issues_by_path(
    path: String,
    search: Option<String>,
) -> Result<Vec<GitHubIssue>, String> {
    tokio::task::spawn_blocking(move || {
        provider_at(&path).list_issues(Path::new(&path), search.as_deref())
    })
    .await
    .map_err(|e| format!("list_github_issues_by_path task join failed: {e}"))?
}

#[tauri::command]
pub async fn get_github_issue_by_path(
    path: String,
    issue_number: u64,
) -> Result<GitHubIssue, String> {
    tokio::task::spawn_blocking(move || {
        provider_at(&path).get_issue(Path::new(&path), issue_number)
    })
    .await
    .map_err(|e| format!("get_github_issue_by_path task join failed: {e}"))?
}

#[tauri::command]
pub fn suggest_issue_branch_name(issue_number: u64, issue_title: String) -> Result<String, String> {
    // Pure in-memory string formatting — safe on the main thread.
    Ok(crate::github::suggest_branch_name(issue_number, &issue_title))
}

fn resolve_workspace_cwd(state: &AppStateStore, workspace_id: &str) -> Result<String, String> {
    let snapshot = state.snapshot();
    let ws = snapshot
        .workspaces
        .iter()
        .find(|w| w.workspace_id.0 == workspace_id)
        .ok_or_else(|| format!("No workspace found: {workspace_id}"))?;

    // Prefer project_root (main repo) since `gh issue` needs the main repo, not a worktree.
    // But validate it's actually a git repo — ghost workspaces can have stale project_root.
    if let Some(ref root) = ws.project_root {
        if crate::config::workspace_config::find_git_root(std::path::Path::new(root)).is_some() {
            return Ok(root.clone());
        }
    }

    let cwd = &ws.cwd;
    if crate::config::workspace_config::find_git_root(std::path::Path::new(cwd)).is_some() {
        return Ok(cwd.clone());
    }

    Err(format!(
        "Workspace {workspace_id} has no valid git repository path (project_root: {:?}, cwd: {})",
        ws.project_root, ws.cwd
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn publication_rows(number: u32) -> Vec<crate::github::SourcedPr> {
        vec![crate::github::SourcedPr {
            pr: serde_json::from_value(serde_json::json!({
                "number": number, "state": "OPEN", "title": "Synthetic PR",
                "url": format!("https://example.test/pr/{number}"), "head_branch": "fixture",
            }))
            .unwrap(),
            source: crate::github::PrSource::Branch,
            checkout_branch: Some("fixture".into()),
        }]
    }

    async fn overlapping_refresh(clear: bool) {
        let store = AppStateStore::default();
        let id = store.create_workspace().0;
        store.set_workspace_worktree(&id, "/synthetic/worktree".into(), "fixture".into());
        let (done_tx, done_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let old = refresh_workspace_pr_with_lookup(&store, &id, move |cwd| {
            assert_eq!(cwd, "/synthetic/worktree");
            let old_answer = publication_rows(10);
            done_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            Ok((None, Ok(old_answer)))
        });
        let fresh = async {
            done_rx.await.unwrap();
            let result = refresh_workspace_pr_with_lookup(&store, &id, move |_| {
                Ok((None, Ok(if clear { vec![] } else { publication_rows(11) })))
            })
            .await;
            release_tx.send(()).unwrap();
            result.unwrap()
        };
        let (old_result, _) = tokio::join!(old, fresh);
        let snapshot = store.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == id)
            .unwrap();
        let expected = if clear { None } else { Some(11) };
        assert_eq!(ws.pr_number, expected);
        assert_eq!(ws.prs.first().map(|p| p.number), expected);
        assert!(
            !old_result.unwrap(),
            "stale command completion must not report a write"
        );
    }

    #[tokio::test]
    async fn pr_publication_actual_refresh_boundary_refuses_overlapping_write() {
        overlapping_refresh(false).await;
    }

    #[tokio::test]
    async fn pr_publication_actual_refresh_boundary_refuses_overlapping_clear() {
        overlapping_refresh(true).await;
    }

    #[tokio::test]
    async fn pr_publication_actual_refresh_error_preserves_without_error_to_caller() {
        let store = std::sync::Arc::new(AppStateStore::default());
        let id = store.create_workspace().0;
        assert!(refresh_workspace_pr_with_lookup(&store, &id, |_| {
            Ok((None, Ok(publication_rows(11))))
        })
        .await
        .unwrap());
        let before = store
            .workspace_pr_poll_lookups()
            .into_iter()
            .find(|t| t.workspace_id == id)
            .unwrap();
        let worker = store.clone();
        assert!(!refresh_workspace_pr_with_lookup(&store, &id, move |_| {
            assert!(
                !worker.publish_workspace_pr_lookup(
                    &before,
                    crate::github::WorkspacePrsOutcome::Write(publication_rows(10))
                ),
                "capture must precede external I/O"
            );
            Ok((None, Err("Detached HEAD / fixture unavailable".into())))
        })
        .await
        .unwrap());
        let snapshot = store.snapshot();
        let ws = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == id)
            .unwrap();
        assert_eq!(ws.pr_number, Some(11));
        assert_eq!(ws.prs[0].number, 11);
    }

    #[tokio::test]
    async fn pr_publication_actual_mutation_boundary_fences_before_io_and_after_success() {
        let store = std::sync::Arc::new(AppStateStore::default());
        store.clear_workspaces();
        let a = store.create_workspace().0;
        let b = store.create_workspace().0;
        store.update_workspace_cwd(&a, "/synthetic/a".into());
        store.update_workspace_cwd(&b, "/synthetic/b".into());
        let targets = store.workspace_pr_poll_lookups();
        let old_a = targets
            .iter()
            .find(|t| t.workspace_id == a)
            .unwrap()
            .clone();
        let old_b = targets
            .iter()
            .find(|t| t.workspace_id == b)
            .unwrap()
            .clone();
        let worker = store.clone();
        let worker_a = a.clone();
        let (before_refused, during) =
            run_pr_mutation(&store, "/synthetic/a".into(), "fixture", move |_| {
                let before_refused = !worker.publish_workspace_pr_lookup(
                    &old_a,
                    crate::github::WorkspacePrsOutcome::Write(publication_rows(10)),
                );
                let during = worker
                    .workspace_pr_poll_lookups()
                    .into_iter()
                    .find(|t| t.workspace_id == worker_a)
                    .unwrap();
                Ok((before_refused, during))
            })
            .await
            .unwrap();
        assert!(
            before_refused,
            "mutation must revoke already pending answers before external I/O"
        );
        assert!(
            !store.publish_workspace_pr_lookup(
                &during,
                crate::github::WorkspacePrsOutcome::Write(publication_rows(12))
            ),
            "successful mutation must revoke during-mutation answers"
        );
        assert!(store.publish_workspace_pr_lookup(
            &old_b,
            crate::github::WorkspacePrsOutcome::Write(publication_rows(20))
        ));
    }

    fn publication_workspace(store: &AppStateStore, name: &str, root: &str) -> String {
        let id = store
            .create_empty_workspace_at_path(std::path::PathBuf::from(format!(
                "/synthetic/{name}-cwd"
            )))
            .0;
        store.set_workspace_worktree(&id, format!("/synthetic/{name}"), "fixture".into());
        store.set_workspace_project_root(&id, root.into());
        id
    }

    fn publication_pill(store: &AppStateStore, id: &str) -> serde_json::Value {
        let workspace = store.find_workspace(id).unwrap();
        serde_json::json!({
            "prs": workspace.prs,
            "pr_number": workspace.pr_number,
            "pr_state": workspace.pr_state,
            "pr_url": workspace.pr_url,
            "pr_head_branch": workspace.pr_head_branch,
        })
    }

    async fn mutation_scope_survives_close(clear: bool, create_during: bool, succeed: bool) {
        let store = AppStateStore::default();
        store.clear_workspaces();
        let a = publication_workspace(&store, "a", "/synthetic/repository");
        let mut b =
            (!create_during).then(|| publication_workspace(&store, "b", "/synthetic/repository"));
        let c = publication_workspace(&store, "c", "/synthetic/unrelated");
        let before = store.workspace_pr_poll_lookups();
        let unrelated = before.iter().find(|t| t.workspace_id == c).unwrap().clone();
        let (started_tx, started_rx) = tokio::sync::oneshot::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let mutation = run_pr_mutation(&store, "/synthetic/a".into(), "fixture", move |path| {
            assert_eq!(path, "/synthetic/a");
            started_tx.send(()).unwrap();
            release_rx
                .recv_timeout(std::time::Duration::from_secs(5))
                .unwrap();
            if succeed {
                Ok(())
            } else {
                Err("synthetic mutation failure".into())
            }
        });
        let interleave = async {
            started_rx.await.unwrap();
            for token in before.iter().filter(|t| t.workspace_id != c) {
                assert!(
                    !store.publish_workspace_pr_lookup(
                        token,
                        crate::github::WorkspacePrsOutcome::Write(publication_rows(10))
                    ),
                    "initial revocation must precede mutation I/O"
                );
            }
            // This B did not exist at the first revocation: retaining only
            // initial workspace IDs is insufficient even after A closes.
            let b = b
                .get_or_insert_with(|| publication_workspace(&store, "b", "/synthetic/repository"));
            let mut seed_rows = publication_rows(21);
            seed_rows.extend(publication_rows(22));
            assert!(store.update_workspace_prs(b, crate::workspace_pr_rows(seed_rows)));
            let expected = publication_pill(&store, b);
            assert_eq!(expected["prs"].as_array().unwrap().len(), 2);
            let during = store
                .workspace_pr_poll_lookups()
                .into_iter()
                .find(|t| t.workspace_id == *b)
                .unwrap();
            let delayed = if clear {
                crate::github::WorkspacePrsOutcome::Clear
            } else {
                crate::github::WorkspacePrsOutcome::Write(publication_rows(10))
            };
            store.close_workspace(&a).unwrap();
            assert!(store.find_workspace(&a).is_none());
            assert_eq!(publication_pill(&store, b), expected);
            release_tx.send(()).unwrap();
            (b.clone(), during, delayed, expected)
        };
        let (result, (b, during, delayed, expected)) = tokio::join!(mutation, interleave);
        if succeed {
            result.unwrap();
        } else {
            assert_eq!(result.unwrap_err(), "synthetic mutation failure");
        }
        assert!(store.publish_workspace_pr_lookup(
            &unrelated,
            crate::github::WorkspacePrsOutcome::Write(publication_rows(30))
        ));
        assert_eq!(store.find_workspace(&c).unwrap().pr_number, Some(30));
        let changed = store.publish_workspace_pr_lookup(&during, delayed);
        assert_eq!(
            changed, !succeed,
            "successful mutation must reject sibling's delayed answer after initiating workspace closes"
        );
        if succeed {
            assert_eq!(publication_pill(&store, &b), expected);
            let fresh = store
                .workspace_pr_poll_lookups()
                .into_iter()
                .find(|t| t.workspace_id == b)
                .unwrap();
            assert!(store.publish_workspace_pr_lookup(
                &fresh,
                crate::github::WorkspacePrsOutcome::Write(publication_rows(23))
            ));
        } else {
            assert_eq!(store.find_workspace(&b).unwrap().pr_number, Some(10));
        }
    }

    #[tokio::test]
    async fn pr_publication_actual_mutation_scope_survives_close_for_delayed_write() {
        mutation_scope_survives_close(false, false, true).await;
    }

    #[tokio::test]
    async fn pr_publication_actual_mutation_scope_survives_close_for_delayed_clear() {
        mutation_scope_survives_close(true, false, true).await;
    }

    #[tokio::test]
    async fn pr_publication_actual_mutation_scope_survives_close_for_new_sibling_write() {
        mutation_scope_survives_close(false, true, true).await;
    }

    #[tokio::test]
    async fn pr_publication_actual_mutation_scope_survives_close_for_new_sibling_clear() {
        mutation_scope_survives_close(true, true, true).await;
    }

    #[tokio::test]
    async fn pr_publication_actual_mutation_scope_failure_keeps_during_io_authority() {
        mutation_scope_survives_close(false, false, false).await;
    }

    #[test]
    fn pr_publication_mutating_commands_use_the_publication_invalidation_boundary() {
        let source = include_str!("github.rs")
            .split("#[cfg(test)]\nmod tests")
            .next()
            .unwrap();
        for name in [
            "create_pull_request",
            "merge_pull_request",
            "close_pull_request",
            "reopen_pull_request",
            "set_pr_ready",
            "update_pull_request",
            "refresh_github_read_cache",
        ] {
            let command = source
                .split(&format!("pub async fn {name}("))
                .nth(1)
                .unwrap()
                .split("#[tauri::command]")
                .next()
                .unwrap();
            assert!(
                command.contains("state: State<'_, AppStateStore>"),
                "{name} needs injected local state"
            );
            assert!(
                command.contains("run_pr_mutation("),
                "{name} must revoke publication authority"
            );
        }
    }
    use crate::git_provider::detect::DetectedProvider;
    use crate::git_provider::github::GitHubProvider;
    use crate::git_provider::gitlab::GitLabProvider;
    use crate::git_provider::unsupported::UnsupportedProvider;
    use crate::git_provider::ProviderKind;

    fn detected(kind: ProviderKind) -> DetectedProvider {
        DetectedProvider {
            kind,
            host: Some("git.acme.test".to_string()),
            base_url: Some("https://git.acme.test".to_string()),
            remote_name: Some("origin".to_string()),
        }
    }

    #[test]
    fn an_undeclared_host_refuses_every_operation_by_name() {
        for kind in [ProviderKind::Bitbucket, ProviderKind::AzureDevOps] {
            let provider = UnsupportedProvider::from_detection(&detected(kind));
            for op in Operation::ALL {
                let err = check_operation(&provider, op)
                    .expect_err("an undeclared operation must be refused");
                assert!(
                    err.contains(kind.display_name()),
                    "{kind:?}/{op:?} refusal must name the host: {err}"
                );
                assert!(
                    err.contains(op.describe()),
                    "{kind:?}/{op:?} refusal must name the operation: {err}"
                );
            }
        }
    }

    #[test]
    fn github_permits_every_operation() {
        for op in Operation::ALL {
            assert!(check_operation(&GitHubProvider, op).is_ok(), "{op:?}");
        }
    }

    #[test]
    fn gitlab_withholds_request_changes_and_line_comments() {
        let provider = GitLabProvider::from_detection(&detected(ProviderKind::GitLab));
        for op in Operation::ALL {
            let result = check_operation(&provider, op);
            if matches!(op, Operation::RequestChanges | Operation::LineComments) {
                let err = result.expect_err("GitLab does not declare this");
                assert!(err.contains("GitLab"), "{err}");
                assert!(err.contains(op.describe()), "{err}");
            } else {
                assert!(result.is_ok(), "{op:?} should be served by GitLab");
            }
        }
    }

    /// The declaration must match what the adapter can actually do — a
    /// capability that says yes where the method says no is the failure
    /// these declarations exist to prevent.
    #[test]
    fn gitlab_does_not_declare_an_operation_its_methods_refuse() {
        use crate::git_provider::SourceControlProvider as _;
        let provider = GitLabProvider::from_detection(&detected(ProviderKind::GitLab));
        let comment = crate::github::PrDraftComment {
            file: "src/a.rs".into(),
            body: "note".into(),
            side: "RIGHT".into(),
            line: 12,
            start_line: None,
        };
        assert!(provider
            .add_inline_comment(std::path::Path::new("/tmp"), 1, &comment, "abc")
            .is_err());
        assert!(!provider.operations().line_comments);
    }

    #[test]
    fn a_wordless_comment_or_request_for_changes_is_refused_here() {
        for event in ["comment", "request-changes", ""] {
            for body in ["", "   ", "\n\t"] {
                let err = require_review_body(event, body)
                    .expect_err("an empty body must be refused for this verdict");
                assert!(
                    err.contains("message"),
                    "the refusal must name what is missing: {err}"
                );
            }
            assert!(require_review_body(event, "Looks off to me.").is_ok());
        }
        for body in ["", "   ", "Nice."] {
            assert!(require_review_body("approve", body).is_ok());
        }
    }

    #[test]
    fn verdicts_map_to_their_own_operations() {
        assert_eq!(verdict_operation("approve"), Operation::Approve);
        assert_eq!(verdict_operation("request-changes"), Operation::RequestChanges);
        assert_eq!(verdict_operation("comment"), Operation::Comment);
        assert_eq!(verdict_operation(""), Operation::Comment);
    }

    #[tokio::test]
    async fn a_checkout_without_a_remote_lists_nothing() {
        let dir = tempfile::TempDir::new().unwrap();
        let init = std::process::Command::new("git")
            .arg("init")
            .current_dir(dir.path())
            .output()
            .expect("git");
        assert!(init.status.success());
        let path = dir.path().display().to_string();

        let history = list_pull_requests(path.clone(), "all".into()).await.unwrap();
        assert!(history.is_empty());
        let overview = list_prs_overview(path).await.unwrap();
        assert!(overview.local_only && overview.items.is_empty());
        git_provider::invalidate_detection_cache(Some(dir.path()));
    }
}
