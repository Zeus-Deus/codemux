use std::io::Read;
use std::process::{Child, Command, ExitStatus, Output, Stdio};
use std::sync::mpsc::{self, Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

pub(crate) const MAX_CAPTURE_BYTES: usize = 8 * 1024 * 1024;

pub(crate) struct TimedOutput {
    pub success: bool,
    pub stdout: String,
    pub stderr: String,
    pub stdout_truncated: bool,
}

pub(crate) enum TimedFailure {
    Spawn(std::io::Error),
    Wait(std::io::Error),
    Timeout,
    OutputTooLarge {
        stream: &'static str,
        limit_bytes: usize,
    },
}

#[derive(Default)]
pub(crate) struct CapturedPipe {
    pub(crate) bytes: Vec<u8>,
    pub(crate) exceeded_limit: bool,
}

pub(crate) fn run_timed(
    cmd: Command,
    timeout: Duration,
) -> Result<TimedOutput, TimedFailure> {
    run_timed_with_policy(cmd, timeout, false)
}

pub(crate) fn run_timed_stdout_prefix(
    cmd: Command,
    timeout: Duration,
) -> Result<TimedOutput, TimedFailure> {
    run_timed_with_policy(cmd, timeout, true)
}

pub(crate) fn output_timed(cmd: Command, timeout: Duration) -> Result<Output, TimedFailure> {
    let (status, stdout, stderr) = run_captured(cmd, timeout, usize::MAX)?;
    Ok(Output { status, stdout: stdout.bytes, stderr: stderr.bytes })
}

fn run_timed_with_policy(
    cmd: Command,
    timeout: Duration,
    allow_successful_stdout_prefix: bool,
) -> Result<TimedOutput, TimedFailure> {
    let (status, stdout, stderr) = run_captured(cmd, timeout, MAX_CAPTURE_BYTES)?;
    if stderr.exceeded_limit
        || (stdout.exceeded_limit && (!allow_successful_stdout_prefix || !status.success()))
    {
        return Err(TimedFailure::OutputTooLarge {
            stream: if stderr.exceeded_limit { "stderr" } else { "stdout" },
            limit_bytes: MAX_CAPTURE_BYTES,
        });
    }
    Ok(TimedOutput {
        success: status.success(),
        stdout: String::from_utf8_lossy(&stdout.bytes).into_owned(),
        stderr: String::from_utf8_lossy(&stderr.bytes).into_owned(),
        stdout_truncated: stdout.exceeded_limit,
    })
}

fn run_captured(
    mut cmd: Command,
    timeout: Duration,
    limit: usize,
) -> Result<(ExitStatus, CapturedPipe, CapturedPipe), TimedFailure> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());

    let mut child = cmd.spawn().map_err(TimedFailure::Spawn)?;
    let stdout = drain(child.stdout.take(), limit);
    let stderr = drain(child.stderr.take(), limit);
    let deadline = Instant::now() + timeout;

    match wait_with_deadline(child, deadline) {
        Ok(status) => {
            // The direct child can exit while one of its descendants still
            // owns a write end. The same deadline must cover both drains.
            let stdout = receive(stdout, deadline)?;
            let stderr = receive(stderr, deadline)?;
            Ok((status, stdout, stderr))
        }
        Err(failure) => {
            // Whichever way the wait failed, the child has been killed and
            // reaped by now. A descendant may still hold a write end, so
            // leave the readers to finish when those descriptors close.
            drop(stdout);
            drop(stderr);
            Err(failure)
        }
    }
}

/// Block until the child exits or `deadline` passes.
///
/// Returns the exit status on a normal exit. On every error path the child
/// has been killed *and reaped* before returning, so a caller that gives up
/// on a subprocess can never leak a zombie — the same ownership rule the
/// per-CLI runners always had.
///
/// The obvious `try_wait` + `sleep` loop was what this used to be, and its
/// sleep quantum became the floor on every call: a 3ms `git config --get`
/// cost a full 50ms tick, and a PR lookup doing four of them paid 200ms
/// before any network round trip. A blocking `wait` on its own thread with
/// a `recv_timeout` on the caller's side returns the moment the child is
/// gone and still honours the deadline.
#[cfg(unix)]
fn wait_with_deadline(mut child: Child, deadline: Instant) -> Result<ExitStatus, TimedFailure> {
    let pid = child.id() as libc::id_t;
    let (tx, rx) = mpsc::channel::<()>();
    std::thread::spawn(move || {
        // SAFETY: `info` is a valid, writable siginfo_t for the duration of
        // the call; the pid is one we spawned. Only the return matters.
        let mut info: libc::siginfo_t = unsafe { std::mem::zeroed() };
        loop {
            let rc = unsafe {
                libc::waitid(libc::P_PID, pid, &mut info, libc::WEXITED | libc::WNOWAIT)
            };
            if rc == 0 || std::io::Error::last_os_error().raw_os_error() != Some(libc::EINTR) {
                // Exited (or already reaped by the timeout path → ECHILD;
                // the receiver is gone in that case and the send is moot).
                break;
            }
        }
        let _ = tx.send(());
    });

    let remaining = deadline.saturating_duration_since(Instant::now());
    match rx.recv_timeout(remaining) {
        Ok(()) => reap(&mut child),
        Err(RecvTimeoutError::Timeout) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(TimedFailure::Timeout)
        }
        Err(RecvTimeoutError::Disconnected) => {
            let _ = child.kill();
            let _ = child.wait();
            Err(TimedFailure::Wait(std::io::Error::other(
                "subprocess observer thread exited without reporting",
            )))
        }
    }
}

#[cfg(unix)]
fn reap(child: &mut Child) -> Result<ExitStatus, TimedFailure> {
    child.wait().map_err(|e| {
        let _ = child.kill();
        let _ = child.wait();
        TimedFailure::Wait(e)
    })
}

#[cfg(not(unix))]
fn wait_with_deadline(mut child: Child, deadline: Instant) -> Result<ExitStatus, TimedFailure> {
    const MAX_POLL_INTERVAL: Duration = Duration::from_millis(50);
    let mut interval = Duration::from_micros(250);
    loop {
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(TimedFailure::Timeout);
                }
                std::thread::sleep(interval);
                interval = (interval * 2).min(MAX_POLL_INTERVAL);
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(TimedFailure::Wait(e));
            }
        }
    }
}

fn drain<R: Read + Send + 'static>(
    pipe: Option<R>,
    limit: usize,
) -> Option<Receiver<CapturedPipe>> {
    let pipe = pipe?;
    let (tx, rx) = mpsc::channel();
    std::thread::spawn(move || {
        let _ = tx.send(capture_pipe_limited(pipe, limit));
    });
    Some(rx)
}

pub(crate) fn capture_pipe<R: Read>(pipe: R) -> CapturedPipe {
    capture_pipe_limited(pipe, MAX_CAPTURE_BYTES)
}

fn capture_pipe_limited<R: Read>(mut pipe: R, limit: usize) -> CapturedPipe {
    let mut captured = CapturedPipe::default();
    let mut chunk = [0u8; 8192];
    loop {
        match pipe.read(&mut chunk) {
            Ok(0) => break,
            Ok(count) => {
                let keep = count.min(limit.saturating_sub(captured.bytes.len()));
                captured.bytes.extend_from_slice(&chunk[..keep]);
                captured.exceeded_limit |= keep < count;
            }
            Err(error) if error.kind() == std::io::ErrorKind::Interrupted => continue,
            Err(_) => break,
        }
    }
    captured
}

fn receive(
    reader: Option<Receiver<CapturedPipe>>,
    deadline: Instant,
) -> Result<CapturedPipe, TimedFailure> {
    let Some(reader) = reader else {
        return Ok(CapturedPipe::default());
    };
    match reader.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
        Ok(captured) => Ok(captured),
        Err(RecvTimeoutError::Timeout) => Err(TimedFailure::Timeout),
        Err(RecvTimeoutError::Disconnected) => Err(TimedFailure::Wait(std::io::Error::other(
            "subprocess output reader exited without reporting",
        ))),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn sh(script: &str) -> Command {
        let mut cmd = Command::new("sh");
        cmd.arg("-c").arg(script);
        cmd
    }

    #[test]
    fn small_output_round_trips_on_both_streams() {
        let out = run_timed(sh("echo out; echo err 1>&2"), Duration::from_secs(10))
            .ok()
            .expect("should complete");
        assert!(out.success);
        assert_eq!(out.stdout.trim_end(), "out");
        assert_eq!(out.stderr.trim_end(), "err");
    }

    #[test]
    fn a_non_zero_exit_is_reported_not_treated_as_a_failure_to_run() {
        let out = run_timed(sh("echo partial; exit 3"), Duration::from_secs(10))
            .ok()
            .expect("should complete");
        assert!(!out.success);
        assert_eq!(out.stdout.trim_end(), "partial");
    }

    #[test]
    fn output_larger_than_a_pipe_buffer_completes_with_everything_intact() {
        let out = run_timed(
            sh("head -c 200000 /dev/zero | tr '\\0' x"),
            Duration::from_secs(20),
        )
        .ok()
        .expect("must not time out on a large payload");
        assert!(out.success);
        assert_eq!(out.stdout.len(), 200_000);
        assert!(out.stdout.chars().all(|c| c == 'x'));
    }

    #[test]
    fn a_large_payload_on_stderr_is_drained_too() {
        let out = run_timed(
            sh("head -c 200000 /dev/zero | tr '\\0' y 1>&2"),
            Duration::from_secs(20),
        )
        .ok()
        .expect("must not time out on a large payload");
        assert_eq!(out.stderr.len(), 200_000);
    }

    #[test]
    fn oversized_stdout_is_drained_and_rejected() {
        let script = format!("head -c {} /dev/zero", MAX_CAPTURE_BYTES + 200_000);
        let result = run_timed(sh(&script), Duration::from_secs(20));
        assert!(matches!(
            result,
            Err(TimedFailure::OutputTooLarge {
                stream: "stdout",
                limit_bytes: MAX_CAPTURE_BYTES
            })
        ));
    }

    #[test]
    fn oversized_stderr_is_drained_and_rejected() {
        let script = format!("head -c {} /dev/zero 1>&2", MAX_CAPTURE_BYTES + 200_000);
        let result = run_timed(sh(&script), Duration::from_secs(20));
        assert!(matches!(
            result,
            Err(TimedFailure::OutputTooLarge {
                stream: "stderr",
                limit_bytes: MAX_CAPTURE_BYTES
            })
        ));
    }

    #[test]
    fn output_timed_keeps_raw_output_past_the_cap() {
        let script = format!("head -c {} /dev/zero; printf '\\377' 1>&2; exit 2", MAX_CAPTURE_BYTES + 200_000);
        let output = output_timed(sh(&script), Duration::from_secs(20))
            .ok()
            .expect("uncapped output must not be rejected");
        assert_eq!(output.status.code(), Some(2));
        assert_eq!(output.stdout.len(), MAX_CAPTURE_BYTES + 200_000);
        assert_eq!(output.stderr, [0xff]);
    }

    #[test]
    fn output_timed_kills_a_child_past_the_deadline() {
        let started = Instant::now();
        let result = output_timed(sh("sleep 30"), Duration::from_millis(300));
        assert!(matches!(result, Err(TimedFailure::Timeout)));
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn successful_prefix_mode_keeps_bounded_stdout() {
        let script = format!("head -c {} /dev/zero", MAX_CAPTURE_BYTES + 200_000);
        let output = run_timed_stdout_prefix(sh(&script), Duration::from_secs(20))
            .ok()
            .expect("successful diff output should retain its prefix");
        assert!(output.success);
        assert_eq!(output.stdout.len(), MAX_CAPTURE_BYTES);
        assert!(output.stdout_truncated);
    }

    #[test]
    fn prefix_mode_rejects_oversized_failed_or_stderr_output() {
        for script in [
            format!("head -c {} /dev/zero; exit 4", MAX_CAPTURE_BYTES + 200_000),
            format!("head -c {} /dev/zero 1>&2", MAX_CAPTURE_BYTES + 200_000),
        ] {
            assert!(matches!(
                run_timed_stdout_prefix(sh(&script), Duration::from_secs(20)),
                Err(TimedFailure::OutputTooLarge { .. })
            ));
        }
    }

    #[test]
    fn a_child_that_outlives_the_deadline_is_killed_and_reported_as_a_timeout() {
        let started = Instant::now();
        let result = run_timed(sh("sleep 30"), Duration::from_millis(300));
        assert!(matches!(result, Err(TimedFailure::Timeout)));
        assert!(
            started.elapsed() < Duration::from_secs(10),
            "the deadline must be enforced, not waited out"
        );
    }

    #[cfg(unix)]
    #[test]
    fn exited_child_with_a_descendant_holding_stdout_obeys_the_deadline() {
        let started = Instant::now();
        let status = sh("sleep 2 & exit 7").status().unwrap();
        assert_eq!(status.code(), Some(7));
        assert!(started.elapsed() < Duration::from_secs(1));

        let started = Instant::now();
        let result = run_timed(sh("sleep 2 & exit 7"), Duration::from_millis(250));
        assert!(matches!(result, Err(TimedFailure::Timeout)));
        assert!(started.elapsed() < Duration::from_secs(1));
    }

    #[test]
    fn a_missing_binary_is_a_spawn_failure_not_a_timeout() {
        let result = run_timed(
            Command::new("codemux-definitely-not-a-real-binary-xyz"),
            Duration::from_secs(5),
        );
        assert!(matches!(result, Err(TimedFailure::Spawn(_))));
    }

    /// The regression behind the rewrite: the old `try_wait` + 50ms sleep
    /// loop made every call cost at least one full sleep quantum, so a
    /// 3ms `git config --get` took 50ms and a PR lookup doing four of them
    /// paid 200ms before any network I/O. A trivially fast child must now
    /// return in a few milliseconds. Measured over several runs so one
    /// slow spawn on a loaded CI box does not fail the assertion alone.
    #[cfg(unix)]
    #[test]
    fn a_fast_child_returns_without_paying_a_poll_quantum() {
        let _ = run_timed(Command::new("true"), Duration::from_secs(10));

        let mut best = Duration::MAX;
        for _ in 0..5 {
            let started = Instant::now();
            let out = run_timed(Command::new("true"), Duration::from_secs(10))
                .ok()
                .expect("`true` should complete");
            best = best.min(started.elapsed());
            assert!(out.success);
        }
        assert!(
            best < Duration::from_millis(40),
            "a fast child took {best:?} at best; the wait must return on exit, not on a poll tick"
        );
    }

    #[cfg(unix)]
    #[test]
    fn a_slow_child_is_killed_at_the_deadline_not_waited_out() {
        let started = Instant::now();
        let result = run_timed(sh("exec sleep 5"), Duration::from_millis(200));
        let elapsed = started.elapsed();
        assert!(matches!(result, Err(TimedFailure::Timeout)));
        assert!(
            elapsed >= Duration::from_millis(200),
            "returned after {elapsed:?}, before the deadline"
        );
        assert!(
            elapsed < Duration::from_secs(1),
            "timed out after {elapsed:?}; the deadline must be enforced promptly"
        );
    }

    /// The zombie check proper: after a timeout the child must be reaped,
    /// so its pid is no longer a child of ours. `waitpid` on it returning
    /// `ECHILD` is the proof; a zombie would return the pid instead.
    #[cfg(unix)]
    #[test]
    fn a_timed_out_child_is_reaped_not_left_as_a_zombie() {
        let mut cmd = Command::new("sleep");
        cmd.arg("5")
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = cmd.spawn().expect("sleep should spawn");
        let pid = child.id() as libc::pid_t;

        let started = Instant::now();
        let result = wait_with_deadline(child, Instant::now() + Duration::from_millis(200));
        let elapsed = started.elapsed();
        assert!(matches!(result, Err(TimedFailure::Timeout)));
        assert!(elapsed < Duration::from_secs(1), "took {elapsed:?}");

        let mut status: libc::c_int = 0;
        // SAFETY: waitpid on a pid we spawned with a valid status pointer.
        let rc = unsafe { libc::waitpid(pid, &mut status, libc::WNOHANG) };
        let errno = std::io::Error::last_os_error().raw_os_error();
        assert_eq!(
            rc, -1,
            "waitpid returned {rc}: the child was not reaped by the timeout path"
        );
        assert_eq!(errno, Some(libc::ECHILD), "expected ECHILD, got {errno:?}");
    }

    #[test]
    fn invalid_utf8_degrades_instead_of_losing_the_output() {
        let out = run_timed(sh("printf 'a\\377b'"), Duration::from_secs(10))
            .ok()
            .expect("should complete");
        assert!(out.stdout.starts_with('a'));
        assert!(out.stdout.ends_with('b'));
    }
}
