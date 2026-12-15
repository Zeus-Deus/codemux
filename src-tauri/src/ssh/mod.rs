#![cfg(unix)]

pub mod bootstrap;
pub mod exec;
pub(crate) mod history_process;
pub mod opencode_db_sync;
pub mod probe;
pub mod push;
mod pulled_repo;
pub mod registry;
pub mod sidecar;
pub mod tunnel;
mod tunnel_paths;
pub mod tunnel_supervisor;

pub use opencode_db_sync::{pull_opencode_session, sync_opencode_session};
pub use push::{
    claude_project_dir_name, conventional_remote_path,
    conventional_remote_path_keyed, pull_workspace_back, push_workspace,
    PullOptions, PullResult, PushOptions, PushResult,
};
pub use registry::{
    client_for_workspace, forget_workspace_client, shutdown_all, shutdown_supervisor,
};
