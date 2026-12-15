//! End-to-end smoke test for the persistent PTY daemon.
//!
//! Verifies the core promise of step 1: a child spawned through the daemon
//! survives the controlling client disconnecting. This is the integration
//! test that catches the regression we're guarding against — "the kernel
//! sent SIGHUP to the agent when the Tauri app exited" — without needing
//! to launch Tauri at all.
//!
//! Unix-only: the daemon is Unix-only and the Tauri-side `daemon_path_viable`
//! check skips this path entirely on Windows. The whole test file is
//! cfg-gated below so Windows CI doesn't fail to compile.

#![cfg(unix)]

use codemux_lib::pty_daemon::{
    client::PtyDaemonClient,
    server,
};
use std::path::PathBuf;
use std::time::Duration;
use tempfile::TempDir;
use tokio::time::sleep;

/// Spawn the daemon in-process (on a tokio task) and return a connected
/// client. The temp dir keeps the socket scoped to this test so parallel
/// tests don't collide.
async fn boot_daemon(tmp: &TempDir) -> (PathBuf, std::sync::Arc<PtyDaemonClient>) {
    let socket_path: PathBuf = tmp.path().join("ptyd.sock");
    let server_socket = socket_path.clone();
    std::env::set_var("CODEMUX_PTY_DAEMON_DIR", tmp.path());
    tokio::spawn(async move {
        let _ = server::run(server_socket).await;
    });

    for _ in 0..50 {
        if socket_path.exists() {
            break;
        }
        sleep(Duration::from_millis(20)).await;
    }
    assert!(
        socket_path.exists(),
        "daemon failed to create socket within 1s"
    );
    sleep(Duration::from_millis(50)).await;

    let client = PtyDaemonClient::connect(&socket_path)
        .await
        .expect("connect to daemon");
    (socket_path, client)
}

#[tokio::test(flavor = "multi_thread")]
async fn child_survives_client_disconnect() {
    let tmp = TempDir::new().unwrap();
    let socket_path = tmp.path().join("ptyd.sock");
    let server_socket = socket_path.clone();
    std::env::set_var("CODEMUX_PTY_DAEMON_DIR", tmp.path());
    tokio::spawn(async move {
        let _ = server::run(server_socket).await;
    });
    for _ in 0..50 {
        if socket_path.exists() {
            break;
        }
        sleep(Duration::from_millis(20)).await;
    }
    sleep(Duration::from_millis(50)).await;

    let pid = {
        let client = PtyDaemonClient::connect(&socket_path)
            .await
            .expect("connect 1");
        let pid = client
            .spawn(
                "survive-test".to_string(),
                "ws-1".to_string(),
                vec!["sleep".to_string(), "30".to_string()],
                std::env::temp_dir().to_string_lossy().to_string(),
                vec![],
                24,
                80,
            )
            .await
            .expect("spawn");
        drop(client);
        pid
    };

    // Wait long enough that any SIGHUP-on-disconnect would have killed it.
    sleep(Duration::from_millis(500)).await;

    // Verify via the OS that the process is still alive.
    let alive = unsafe { libc::kill(pid as i32, 0) } == 0;
    assert!(
        alive,
        "spawned child pid={pid} died after the client disconnected — \
         the daemon is supposed to keep it alive"
    );

    let client = PtyDaemonClient::connect(&socket_path)
        .await
        .expect("connect 2");
    client
        .close("survive-test".to_string())
        .await
        .expect("close");
    // Final SIGKILL just in case the close path missed it.
    sleep(Duration::from_millis(100)).await;
    let _ = unsafe { libc::kill(pid as i32, libc::SIGKILL) };
}

#[tokio::test(flavor = "multi_thread")]
async fn hello_spawn_list_resize_and_unknown_session_errors() {
    let tmp = TempDir::new().unwrap();
    let (_socket, client) = boot_daemon(&tmp).await;

    let (pid, version, proto) = client.hello().await.expect("hello");
    assert!(pid > 0, "daemon must report its pid");
    assert!(!version.is_empty(), "daemon must report a version");
    assert_eq!(proto, codemux_lib::pty_daemon::PROTOCOL_VERSION);

    let session_id = "spawn-list-test".to_string();
    let pid = client
        .spawn(
            session_id.clone(),
            "ws-1".to_string(),
            vec!["sleep".to_string(), "30".to_string()],
            std::env::temp_dir().to_string_lossy().to_string(),
            vec![],
            24,
            80,
        )
        .await
        .expect("spawn");
    assert!(pid > 0);
    let list = client.list().await.expect("list");
    let entry = list
        .iter()
        .find(|s| s.session_id == session_id)
        .expect("session should appear in list");
    assert_eq!(entry.pid, pid);
    assert_eq!(entry.workspace_id, "ws-1");

    client
        .resize(session_id.clone(), 50, 200)
        .await
        .expect("resize should succeed");
    let resize_err = client
        .resize("nonexistent".to_string(), 24, 80)
        .await
        .expect_err("resize on unknown session must error");
    let write_err = client
        .write("never-existed".to_string(), b"hello")
        .await
        .expect_err("write to unknown session must error");
    for err in [resize_err, write_err] {
        assert!(
            format!("{err}").contains("unknown session"),
            "unexpected error shape: {err}"
        );
    }

    client.close(session_id).await.expect("close");
}

#[tokio::test(flavor = "multi_thread")]
async fn exited_children_are_reaped_and_evicted_regardless_of_code() {
    let tmp = TempDir::new().unwrap();
    let (_socket, client) = boot_daemon(&tmp).await;

    for (session_id, program) in [("exit-code-zero", "/usr/bin/true"), ("exit-code-nonzero", "/usr/bin/false")] {
        client
            .spawn(
                session_id.to_string(),
                "ws-1".to_string(),
                vec![program.to_string()],
                std::env::temp_dir().to_string_lossy().to_string(),
                vec![],
                24,
                80,
            )
            .await
            .unwrap_or_else(|e| panic!("spawn {program}: {e}"));
    }

    sleep(Duration::from_millis(500)).await;

    let list = client.list().await.expect("list");
    for session_id in ["exit-code-zero", "exit-code-nonzero"] {
        assert!(
            !list.iter().any(|s| s.session_id == session_id),
            "{session_id} should be removed after the waiter reaps the child"
        );
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn second_client_sees_session_from_first() {
    let tmp = TempDir::new().unwrap();
    let socket_path = tmp.path().join("ptyd.sock");
    let server_socket = socket_path.clone();
    std::env::set_var("CODEMUX_PTY_DAEMON_DIR", tmp.path());
    tokio::spawn(async move {
        let _ = server::run(server_socket).await;
    });
    for _ in 0..50 {
        if socket_path.exists() {
            break;
        }
        sleep(Duration::from_millis(20)).await;
    }
    sleep(Duration::from_millis(50)).await;

    let session_id = "reconnect-test".to_string();
    let pid_from_first = {
        let client = PtyDaemonClient::connect(&socket_path)
            .await
            .expect("first connect");
        let pid = client
            .spawn(
                session_id.clone(),
                "ws-1".to_string(),
                vec!["sleep".to_string(), "30".to_string()],
                std::env::temp_dir().to_string_lossy().to_string(),
                vec![],
                24,
                80,
            )
            .await
            .expect("spawn");
        drop(client);
        pid
    };

    sleep(Duration::from_millis(200)).await;

    let client2 = PtyDaemonClient::connect(&socket_path)
        .await
        .expect("second connect");
    let list = client2.list().await.expect("list");
    let entry = list
        .iter()
        .find(|s| s.session_id == session_id)
        .expect("session should persist across client reconnect");
    assert_eq!(entry.pid, pid_from_first);

    client2.close(session_id).await.expect("close");
    sleep(Duration::from_millis(100)).await;
    let _ = unsafe { libc::kill(pid_from_first as i32, libc::SIGKILL) };
}

async fn drain_until_quiet(
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
    quiet: Duration,
    max: Duration,
) {
    let hard_deadline = tokio::time::Instant::now() + max;
    loop {
        if tokio::time::Instant::now() >= hard_deadline {
            break;
        }
        match tokio::time::timeout(quiet, rx.recv()).await {
            Ok(Some(_)) => continue,
            Ok(None) => break,
            Err(_) => break,
        }
    }
}

async fn count_bytes_for(
    rx: &mut tokio::sync::mpsc::UnboundedReceiver<Vec<u8>>,
    dur: Duration,
) -> usize {
    let deadline = tokio::time::Instant::now() + dur;
    let mut total = 0usize;
    loop {
        let now = tokio::time::Instant::now();
        if now >= deadline {
            break;
        }
        match tokio::time::timeout(deadline - now, rx.recv()).await {
            Ok(Some(chunk)) => total += chunk.len(),
            Ok(None) => break,
            Err(_) => break,
        }
    }
    total
}

#[tokio::test(flavor = "multi_thread")]
async fn set_flow_paused_stops_and_resumes_output() {
    let tmp = TempDir::new().unwrap();
    let (_socket, client) = boot_daemon(&tmp).await;

    let session_id = "flow-control-test".to_string();
    client
        .spawn(
            session_id.clone(),
            "ws-flow".to_string(),
            vec!["yes".to_string()],
            std::env::temp_dir().to_string_lossy().to_string(),
            vec![],
            24,
            80,
        )
        .await
        .expect("spawn yes");

    let mut rx = client.attach(session_id.clone()).await.expect("attach");

    let flowing = count_bytes_for(&mut rx, Duration::from_millis(300)).await;
    assert!(
        flowing > 50_000,
        "expected a flood of output while flowing, got only {flowing} bytes"
    );

    client
        .set_flow_paused(session_id.clone(), true)
        .await
        .expect("pause");
    drain_until_quiet(
        &mut rx,
        Duration::from_millis(250),
        Duration::from_secs(4),
    )
    .await;

    let while_paused = count_bytes_for(&mut rx, Duration::from_millis(500)).await;
    assert!(
        while_paused < 8192,
        "expected ~no output while paused, got {while_paused} bytes (pause not honoured?)"
    );

    client
        .set_flow_paused(session_id.clone(), false)
        .await
        .expect("resume");
    let after_resume = count_bytes_for(&mut rx, Duration::from_millis(300)).await;
    assert!(
        after_resume > 50_000,
        "expected output to resume flooding, got only {after_resume} bytes"
    );

    client.close(session_id).await.expect("close");
}

#[tokio::test(flavor = "multi_thread")]
async fn attach_clears_a_stale_flow_pause() {
    let tmp = TempDir::new().unwrap();
    let (socket_path, client) = boot_daemon(&tmp).await;

    let session_id = "flow-attach-reset".to_string();
    client
        .spawn(
            session_id.clone(),
            "ws-flow2".to_string(),
            vec!["yes".to_string()],
            std::env::temp_dir().to_string_lossy().to_string(),
            vec![],
            24,
            80,
        )
        .await
        .expect("spawn yes");

    {
        let mut rx = client.attach(session_id.clone()).await.expect("attach 1");
        let flowing = count_bytes_for(&mut rx, Duration::from_millis(200)).await;
        assert!(flowing > 0, "expected output before pause");
        client
            .set_flow_paused(session_id.clone(), true)
            .await
            .expect("pause");
    }
    drop(client);
    sleep(Duration::from_millis(150)).await;

    let client2 = PtyDaemonClient::connect(&socket_path)
        .await
        .expect("reconnect");
    let mut rx2 = client2.attach(session_id.clone()).await.expect("attach 2");
    let after_reattach = count_bytes_for(&mut rx2, Duration::from_millis(400)).await;
    assert!(
        after_reattach > 50_000,
        "attach must clear a stale pause; got only {after_reattach} bytes"
    );

    client2.close(session_id).await.expect("close");
}
