//! Cancellation-safe subprocesses for the bounded workspace history phase.

use tokio::process::Command;

pub(crate) use crate::ssh_policy::owned_output as output;

pub(crate) async fn ssh_command(target: &str) -> Result<Command, String> {
    super::exec::verified_ssh_command(target, 10)
        .await
        .map_err(|error| format!("SSH route check failed: {error}"))
}

pub(crate) async fn within_deadline<T>(
    budget: std::time::Duration,
    transfer: impl std::future::Future<Output = Result<T, String>>,
) -> Result<T, String> {
    tokio::time::timeout(budget, transfer)
        .await
        .map_err(|_| format!("workspace history sync exceeded {budget:?}"))?
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::ssh_policy::ProcessGroup;
    use std::process::Stdio;
    use std::time::Duration;
    use tokio::io::{AsyncBufReadExt as _, BufReader};

    #[tokio::test]
    async fn history_process_group_closes_transport_pipes_on_cancellation() {
        let mut command = Command::new("sh");
        command
            .args(["-c", "sleep 60 & echo ready; wait"])
            .stdout(Stdio::piped());
        let mut child = ProcessGroup::spawn(&mut command).unwrap();
        let mut stdout = BufReader::new(child.0.stdout.take().unwrap());
        let mut line = String::new();
        tokio::time::timeout(Duration::from_secs(3), stdout.read_line(&mut line))
            .await
            .unwrap()
            .unwrap();
        assert_eq!(line.trim(), "ready");

        drop(child);
        line.clear();
        let count = tokio::time::timeout(Duration::from_secs(3), stdout.read_line(&mut line))
            .await
            .expect("the shell and its child both released stdout")
            .unwrap();
        assert_eq!(count, 0);
    }

    #[tokio::test]
    async fn history_process_collects_both_streams_and_input() {
        let mut command = Command::new("sh");
        command.args(["-c", "cat; printf notice >&2"]);
        let out = output(&mut command, Some(b"history fixture"))
            .await
            .unwrap();
        assert!(out.status.success());
        assert_eq!(out.stdout, b"history fixture");
        assert_eq!(out.stderr, b"notice");
    }
}
