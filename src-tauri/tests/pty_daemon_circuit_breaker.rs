#![cfg(unix)]

use codemux_lib::pty_daemon::supervisor;
use serial_test::serial;

#[test]
#[serial]
fn circuit_starts_closed() {
    supervisor::reset_circuit();
    assert!(!supervisor::circuit_is_open());
    assert_eq!(supervisor::total_failures(), 0);
}

#[test]
#[serial]
fn ensure_daemon_failure_into_bogus_dir_trips_circuit_after_three_strikes() {
    supervisor::reset_circuit();
    std::env::set_var("CODEMUX_PTY_DAEMON_DIR", "/sys/codemux-test-bogus");

    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();

    for i in 1..=3 {
        let result = rt.block_on(supervisor::ensure_daemon());
        assert!(
            result.is_err(),
            "iteration {i}: ensure_daemon must fail against /sys/"
        );
    }
    assert!(supervisor::circuit_is_open(), "circuit should be open by now");

    let pre = supervisor::total_failures();
    let result = rt.block_on(supervisor::ensure_daemon());
    let err = match result {
        Ok(_) => panic!("ensure_daemon must fast-fail once circuit is open"),
        Err(e) => e,
    };
    assert!(
        format!("{err}").contains("circuit breaker open"),
        "expected fast-fail sentinel, got: {err}"
    );
    assert_eq!(
        supervisor::total_failures(),
        pre,
        "fast-fail should NOT count against the failure budget"
    );

    supervisor::reset_circuit();
    std::env::remove_var("CODEMUX_PTY_DAEMON_DIR");
}

#[ignore]
#[test]
#[serial]
fn reset_circuit_clears_state() {
    supervisor::reset_circuit();
    std::env::set_var("CODEMUX_PTY_DAEMON_DIR", "/sys/codemux-test-bogus");
    let rt = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .unwrap();
    for _ in 0..3 {
        let _ = rt.block_on(supervisor::ensure_daemon());
    }
    assert!(supervisor::circuit_is_open());
    supervisor::reset_circuit();
    assert!(!supervisor::circuit_is_open());
    assert_eq!(supervisor::total_failures(), 0);
    std::env::remove_var("CODEMUX_PTY_DAEMON_DIR");
}
