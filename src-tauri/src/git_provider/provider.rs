use std::path::Path;

use serde::{Deserialize, Serialize};

use super::detect::ProviderKind;
use crate::github::{
    CheckInfo, GhStatus, GitHubIssue, IncomingPrItem, InlineReviewComment,
    PrOverviewStats, PrReviewThread, PrSource, PrTimelineEvent, PrsOverview, PullRequestInfo,
    ReviewComment, SourcedPr,
};

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct Capabilities {
    pub has_pull_requests: bool,
    pub has_checks: bool,
    pub has_issues: bool,
    pub has_inline_comments: bool,
    pub has_review_threads: bool,
    pub has_deployments: bool,
    pub has_reviews: bool,
    pub has_fork_pr_fetch: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Operation {
    ListRead,
    Comment,
    Approve,
    RequestChanges,
    LineComments,
    MergeWithStrategies,
    DraftReadyCloseReopen,
    ChecksStatus,
    Timeline,
    ThreadReply,
    ThreadResolve,
}

impl Operation {
    pub fn describe(self) -> &'static str {
        match self {
            Operation::ListRead => "list or read pull requests",
            Operation::Comment => "comment on a pull request",
            Operation::Approve => "approve a pull request",
            Operation::RequestChanges => "request changes on a pull request",
            Operation::LineComments => "leave line comments on a diff",
            Operation::MergeWithStrategies => "merge a pull request",
            Operation::DraftReadyCloseReopen => "change a pull request's draft or open state",
            Operation::ChecksStatus => "read check or pipeline status",
            Operation::Timeline => "read a pull request's timeline",
            Operation::ThreadReply => "reply to a review thread",
            Operation::ThreadResolve => "resolve or unresolve a review thread",
        }
    }

    pub const ALL: [Operation; 11] = [
        Operation::ListRead,
        Operation::Comment,
        Operation::Approve,
        Operation::RequestChanges,
        Operation::LineComments,
        Operation::MergeWithStrategies,
        Operation::DraftReadyCloseReopen,
        Operation::ChecksStatus,
        Operation::Timeline,
        Operation::ThreadReply,
        Operation::ThreadResolve,
    ];
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, Default)]
pub struct OperationCapabilities {
    pub list_read: bool,
    pub comment: bool,
    pub approve: bool,
    pub request_changes: bool,
    pub line_comments: bool,
    pub merge_with_strategies: bool,
    pub draft_ready_close_reopen: bool,
    pub checks_status: bool,
    pub timeline: bool,
    pub thread_reply: bool,
    pub thread_resolve: bool,
}

impl OperationCapabilities {
    pub fn all() -> Self {
        Self {
            list_read: true,
            comment: true,
            approve: true,
            request_changes: true,
            line_comments: true,
            merge_with_strategies: true,
            draft_ready_close_reopen: true,
            checks_status: true,
            timeline: true,
            thread_reply: true,
            thread_resolve: true,
        }
    }

    pub fn allows(&self, op: Operation) -> bool {
        match op {
            Operation::ListRead => self.list_read,
            Operation::Comment => self.comment,
            Operation::Approve => self.approve,
            Operation::RequestChanges => self.request_changes,
            Operation::LineComments => self.line_comments,
            Operation::MergeWithStrategies => self.merge_with_strategies,
            Operation::DraftReadyCloseReopen => self.draft_ready_close_reopen,
            Operation::ChecksStatus => self.checks_status,
            Operation::Timeline => self.timeline,
            Operation::ThreadReply => self.thread_reply,
            Operation::ThreadResolve => self.thread_resolve,
        }
    }
}

/// Contract every hosting integration satisfies.
///
/// Implementations are stateless handles held behind an `Arc` by the
/// registry; they carry no per-repository state, so every method takes
/// the repository path it should operate on.
pub trait SourceControlProvider: Send + Sync {
    fn kind(&self) -> ProviderKind;

    fn capabilities(&self) -> Capabilities;

    fn operations(&self) -> OperationCapabilities;

    fn is_implemented(&self) -> bool {
        true
    }

    fn cli_available(&self) -> bool;

    fn auth_status(&self) -> GhStatus;

    fn branch_pull_request(&self, repo_path: &Path) -> Result<Option<PullRequestInfo>, String>;

    fn workspace_pull_request(&self, repo_path: &Path) -> Result<Option<PullRequestInfo>, String>;

    fn workspace_pull_requests(&self, repo_path: &Path) -> Result<Vec<SourcedPr>, String> {
        Ok(self
            .workspace_pull_request(repo_path)?
            .into_iter()
            .map(|pr| SourcedPr {
                pr,
                source: PrSource::Branch,
                checkout_branch: None,
            })
            .collect())
    }

    fn list_pull_requests(
        &self,
        repo_path: &Path,
        state: &str,
    ) -> Result<Vec<PullRequestInfo>, String>;

    fn list_incoming_pull_requests(
        &self,
        repo_path: &Path,
        base_branch: &str,
    ) -> Result<Vec<IncomingPrItem>, String>;

    /// Every open pull request in this repository, with the viewer
    /// relation (who is asking, who is asked). This is what the Pull
    /// Requests page lists, and it is the call whose latency the user
    /// watches — so it carries only what the host serves cheaply.
    ///
    /// A provider that can answer the CI rollup for free (GitLab's merge
    /// request list already carries `head_pipeline`) fills `checks` here
    /// and the page never makes the second call. A provider that cannot
    /// leaves it `None`, meaning "not measured yet".
    fn pull_requests_overview(&self, repo_path: &Path) -> Result<PrsOverview, String>;

    /// The expensive half of the same rows: CI rollup and line counts,
    /// keyed by number so the page can merge them into a list it has
    /// already painted. Only called when `pull_requests_overview` left
    /// `checks` unanswered.
    fn pull_requests_overview_stats(
        &self,
        repo_path: &Path,
    ) -> Result<Vec<PrOverviewStats>, String>;

    fn get_pull_request(&self, repo_path: &Path, number: u32) -> Result<PullRequestInfo, String>;

    fn create_pull_request(
        &self,
        repo_path: &Path,
        title: &str,
        body: &str,
        base: Option<&str>,
        draft: bool,
    ) -> Result<PullRequestInfo, String>;

    fn merge_pull_request(
        &self,
        repo_path: &Path,
        number: u32,
        method: &str,
        delete_branch: bool,
        commit_title: Option<&str>,
        commit_body: Option<&str>,
    ) -> Result<(), String>;

    fn close_pull_request(&self, repo_path: &Path, number: u32) -> Result<(), String>;

    fn reopen_pull_request(&self, repo_path: &Path, number: u32) -> Result<(), String>;

    fn set_pull_request_ready(
        &self,
        repo_path: &Path,
        number: u32,
        ready: bool,
    ) -> Result<(), String>;

    fn update_pull_request(
        &self,
        repo_path: &Path,
        number: u32,
        title: Option<&str>,
        body: Option<&str>,
    ) -> Result<(), String>;

    fn request_pull_request_review(
        &self,
        repo_path: &Path,
        number: u32,
        reviewer: &str,
    ) -> Result<(), String>;

    fn check_log_excerpt(
        &self,
        repo_path: &Path,
        number: u32,
        check_name: &str,
    ) -> Result<String, String>;

    fn pull_request_diff(
        &self,
        repo_path: &Path,
        number: u32,
        full: bool,
    ) -> Result<String, String>;

    fn pull_request_review_diff(
        &self,
        repo_path: &Path,
        number: u32,
    ) -> Result<String, String>;

    fn add_inline_comment(
        &self,
        repo_path: &Path,
        number: u32,
        comment: &crate::github::PrDraftComment,
        commit_id: &str,
    ) -> Result<(), String>;

    fn submit_review_with_comments(
        &self,
        repo_path: &Path,
        number: u32,
        event: &str,
        body: &str,
        comments: &[crate::github::PrDraftComment],
        commit_id: &str,
    ) -> Result<(), String>;

    fn pull_request_checks(
        &self,
        repo_path: &Path,
        number: Option<u32>,
    ) -> Result<Vec<CheckInfo>, String>;

    fn pull_request_review_comments(
        &self,
        repo_path: &Path,
        number: Option<u32>,
    ) -> Result<Vec<ReviewComment>, String>;

    fn pull_request_inline_comments(
        &self,
        repo_path: &Path,
        number: u32,
    ) -> Result<Vec<InlineReviewComment>, String>;

    fn pull_request_review_threads(
        &self,
        repo_path: &Path,
        number: u32,
    ) -> Result<Vec<PrReviewThread>, String>;

    fn reply_to_review_thread(
        &self,
        repo_path: &Path,
        number: u32,
        thread_id: &str,
        root_comment_id: Option<u64>,
        body: &str,
    ) -> Result<(), String>;

    fn set_review_thread_resolved(
        &self,
        repo_path: &Path,
        number: u32,
        thread_id: &str,
        resolved: bool,
    ) -> Result<(), String>;

    fn submit_pull_request_review(
        &self,
        repo_path: &Path,
        number: u32,
        event: &str,
        body: &str,
    ) -> Result<(), String>;

    fn pull_request_timeline(
        &self,
        repo_path: &Path,
        number: u32,
    ) -> Result<Vec<PrTimelineEvent>, String>;

    fn list_issues(&self, repo_path: &Path, search: Option<&str>)
        -> Result<Vec<GitHubIssue>, String>;

    fn get_issue(&self, repo_path: &Path, number: u64) -> Result<GitHubIssue, String>;

    /// Same as [`get_issue`](Self::get_issue) but bypassing any TTL
    /// cache. The linked-issue card on a workspace is written from this:
    /// it is the stored copy other UI reads, so it must not be seeded
    /// from a minute-old list.
    fn get_issue_fresh(&self, repo_path: &Path, number: u64) -> Result<GitHubIssue, String>;

    fn fork_pr_fetch_refspec(&self, number: u32, local_branch: &str) -> Option<String>;
}
