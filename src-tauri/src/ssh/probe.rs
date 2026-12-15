use serde::{Deserialize, Serialize};
use std::time::Duration;
use tokio::time::timeout;

use crate::ssh::exec::{codemux_remote_command, one_shot_args};

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ProbeOutcome {
    Reachable {
        codemux_remote_version: Option<String>,
        uname: Option<String>,
        /// True when the remote emitted a `CMR:` line that is neither
        /// `NOT_INSTALLED` nor a parseable `version` JSON payload —
        /// i.e. *something* is present at the install path / on PATH
        /// but it doesn't produce valid version output. Two corruption
        /// modes from issue #133, two mechanisms:
        ///
        /// - A 0-byte file executes as an empty shell script: exit 0,
        ///   no output → the probe emits a bare `CMR: ` line.
        /// - A truncated ELF fails to exec (exit 126, "Exec format
        ///   error"); the probe command's `|| printf 'BROKEN\n'`
        ///   fallback (stderr discarded) swallows the noise and emits
        ///   `CMR: BROKEN` (keeping ssh's exit status 0 so we still
        ///   parse stdout instead of reporting Unreachable).
        ///
        /// Both are unparseable as version JSON → classified broken,
        /// not merely missing — the UI can then say "installed but
        /// corrupted — Install to repair" instead of "isn't installed
        /// yet".
        ///
        /// `#[serde(default)]` so payloads serialized before this field
        /// existed still deserialize (to `false`).
        #[serde(default)]
        binary_present_but_broken: bool,
    },
    Unreachable { reason: String },
}

pub struct ProbeOptions<'a> {
    pub ssh_target: &'a str,
    pub timeout: Duration,
}

impl<'a> ProbeOptions<'a> {
    pub fn new(ssh_target: &'a str) -> Self {
        Self {
            ssh_target,
            timeout: Duration::from_secs(8),
        }
    }
}

pub fn build_probe_argv(ssh_target: &str, timeout_secs: u64) -> Vec<String> {
    let mut args = one_shot_args(timeout_secs);
    args.extend([
        "--".into(),
        ssh_target.into(),
        probe_script(),
    ]);
    args
}

fn probe_script() -> String {
    format!(
        "printf 'UNAME: ' ; uname -sm ; printf 'CMR: ' ; \
         ( {} ) 2>/dev/null || printf 'NOT_INSTALLED\\n'",
        codemux_remote_command("version || printf 'BROKEN\\n'")
    )
}

pub async fn probe_host(opts: ProbeOptions<'_>) -> ProbeOutcome {
    let argv = build_probe_argv(opts.ssh_target, opts.timeout.as_secs());
    let result = timeout(opts.timeout + Duration::from_secs(2), async {
        let mut cmd = crate::ssh_policy::checked_ssh(&argv).await?;
        crate::ssh_policy::owned_output(&mut cmd, None).await
    })
    .await;

    let output = match result {
        Ok(Ok(o)) => o,
        Ok(Err(error)) => {
            return ProbeOutcome::Unreachable {
                reason: format!("ssh: {error}"),
            };
        }
        Err(_elapsed) => {
            return ProbeOutcome::Unreachable {
                reason: "ssh probe timed out".to_string(),
            };
        }
    };

    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return ProbeOutcome::Unreachable {
            reason: if stderr.is_empty() {
                format!("ssh exited with status {}", output.status)
            } else {
                stderr
            },
        };
    }

    let stdout = String::from_utf8_lossy(&output.stdout);
    parse_probe_stdout(&stdout)
}

pub fn parse_probe_stdout(stdout: &str) -> ProbeOutcome {
    let mut uname: Option<String> = None;
    let mut cmr_line: Option<String> = None;
    for line in stdout.lines() {
        if let Some(rest) = line.strip_prefix("UNAME: ") {
            uname = Some(rest.trim().to_string());
        } else if let Some(rest) = line.strip_prefix("CMR: ") {
            cmr_line = Some(rest.trim().to_string());
        }
    }
    let mut binary_present_but_broken = false;
    let codemux_remote_version = match cmr_line.as_deref() {
        None | Some("NOT_INSTALLED") => None,
        Some(json_line) => {
            let parsed = serde_json::from_str::<serde_json::Value>(json_line)
                .ok()
                .and_then(|v| v["version"].as_str().map(|s| s.to_string()));
            if parsed.is_none() {
                binary_present_but_broken = true;
            }
            parsed
        }
    };
    ProbeOutcome::Reachable {
        codemux_remote_version,
        uname,
        binary_present_but_broken,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn build_probe_argv_locks_in_batch_mode_and_timeout() {
        let argv = build_probe_argv("zeus@10.0.0.5", 8);
        assert!(argv.iter().any(|a| a == "BatchMode=yes"));
        assert!(argv.iter().any(|a| a == "ConnectTimeout=8"));
        assert!(argv.iter().any(|a| a == "StrictHostKeyChecking=yes"));
        assert!(argv.iter().any(|a| a == "ControlPath=none"));
        let dd = argv.iter().position(|a| a == "--").expect("`--` before the target");
        assert_eq!(argv[dd + 1], "zeus@10.0.0.5");
        assert_eq!(argv.len(), dd + 3);
        assert!(argv.last().unwrap().contains("uname -sm"));
        assert!(argv.last().unwrap().contains("codemux-remote"));
    }

    fn fake_helper(dir: &std::path::Path, body: &str) {
        use std::os::unix::fs::PermissionsExt;
        std::fs::create_dir_all(dir).unwrap();
        let path = dir.join("codemux-remote");
        std::fs::write(&path, format!("#!/bin/sh\n{body}\n")).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
    }

    fn working_helper(version: &str, label: &str) -> String {
        format!(
            "if [ \"$1\" = version ]; then \
               echo '{{\"name\":\"codemux-remote\",\"version\":\"{version}\"}}'; \
             else echo \"{label} $*\"; fi"
        )
    }

    fn run_on_device(
        script: &str,
        home: &std::path::Path,
        path_dir: &std::path::Path,
    ) -> std::process::Output {
        std::process::Command::new("/bin/sh")
            .arg("-c")
            .arg(format!("uname() {{ printf '%s\\n' 'Linux x86_64'; }}\n{script}"))
            .env("HOME", home)
            .env("PATH", path_dir)
            .output()
            .unwrap()
    }

    fn probe_on_device(home: &std::path::Path, path_dir: &std::path::Path) -> ProbeOutcome {
        let output = run_on_device(&probe_script(), home, path_dir);
        assert!(output.status.success(), "{output:?}");
        parse_probe_stdout(&String::from_utf8(output.stdout).unwrap())
    }

    #[test]
    fn probe_reports_the_helper_device_commands_run() {
        let device = tempfile::tempdir().unwrap();
        let home = device.path().join("home");
        let path_dir = device.path().join("path");
        fake_helper(&home.join(".local/bin"), &working_helper("0.9.0", "local"));
        fake_helper(&path_dir, &working_helper("0.1.0", "path"));

        match probe_on_device(&home, &path_dir) {
            ProbeOutcome::Reachable {
                codemux_remote_version,
                uname,
                binary_present_but_broken,
            } => {
                assert_eq!(codemux_remote_version.as_deref(), Some("0.9.0"));
                assert!(uname.is_some());
                assert!(!binary_present_but_broken);
            }
            other => panic!("expected Reachable, got {other:?}"),
        }
        let listed = run_on_device(&codemux_remote_command("workspace list"), &home, &path_dir);
        assert_eq!(String::from_utf8_lossy(&listed.stdout).trim(), "local workspace list");

        std::fs::remove_file(home.join(".local/bin/codemux-remote")).unwrap();
        assert!(matches!(
            probe_on_device(&home, &path_dir),
            ProbeOutcome::Reachable { codemux_remote_version: Some(v), .. } if v == "0.1.0"
        ));
        let listed = run_on_device(&codemux_remote_command("workspace list"), &home, &path_dir);
        assert_eq!(String::from_utf8_lossy(&listed.stdout).trim(), "path workspace list");
    }

    #[test]
    fn probe_tells_a_missing_helper_from_a_broken_one() {
        let device = tempfile::tempdir().unwrap();
        let home = device.path().join("home");
        let path_dir = device.path().join("path");
        std::fs::create_dir_all(&path_dir).unwrap();
        match probe_on_device(&home, &path_dir) {
            ProbeOutcome::Reachable {
                codemux_remote_version,
                binary_present_but_broken,
                ..
            } => {
                assert!(codemux_remote_version.is_none());
                assert!(!binary_present_but_broken, "absent, so the UI offers Install");
            }
            other => panic!("expected Reachable, got {other:?}"),
        }

        fake_helper(&home.join(".local/bin"), "echo 'Exec format error' >&2; exit 126");
        match probe_on_device(&home, &path_dir) {
            ProbeOutcome::Reachable {
                codemux_remote_version,
                binary_present_but_broken,
                ..
            } => {
                assert!(codemux_remote_version.is_none());
                assert!(binary_present_but_broken, "present, so the UI offers Install to repair");
            }
            other => panic!("expected Reachable, got {other:?}"),
        }
    }

    #[test]
    fn parse_probe_stdout_reachable_with_installed_binary() {
        let payload = r#"UNAME: Linux x86_64
CMR: {"name":"codemux-remote","version":"0.3.1","protocol_version":1}
"#;
        match parse_probe_stdout(payload) {
            ProbeOutcome::Reachable {
                codemux_remote_version,
                uname,
                binary_present_but_broken,
            } => {
                assert_eq!(codemux_remote_version.as_deref(), Some("0.3.1"));
                assert_eq!(uname.as_deref(), Some("Linux x86_64"));
                assert!(!binary_present_but_broken);
            }
            other => panic!("expected Reachable, got {other:?}"),
        }
    }

    #[test]
    fn parse_probe_stdout_reachable_without_binary() {
        let payload = "UNAME: Darwin arm64\nCMR: NOT_INSTALLED\n";
        match parse_probe_stdout(payload) {
            ProbeOutcome::Reachable {
                codemux_remote_version,
                uname,
                binary_present_but_broken,
            } => {
                assert!(codemux_remote_version.is_none());
                assert_eq!(uname.as_deref(), Some("Darwin arm64"));
                assert!(!binary_present_but_broken);
            }
            other => panic!("expected Reachable, got {other:?}"),
        }
    }

    #[test]
    fn parse_probe_stdout_unparseable_version_treats_as_missing() {
        let payload = "UNAME: Linux x86_64\nCMR: not-json-at-all\n";
        match parse_probe_stdout(payload) {
            ProbeOutcome::Reachable {
                codemux_remote_version,
                binary_present_but_broken,
                ..
            } => {
                assert!(codemux_remote_version.is_none());
                assert!(binary_present_but_broken);
            }
            other => panic!("expected Reachable, got {other:?}"),
        }
    }

    #[test]
    fn parse_probe_stdout_bare_cmr_from_zero_byte_binary_is_broken() {
        let payload = "UNAME: Linux x86_64\nCMR: ";
        match parse_probe_stdout(payload) {
            ProbeOutcome::Reachable {
                codemux_remote_version,
                uname,
                binary_present_but_broken,
            } => {
                assert!(codemux_remote_version.is_none());
                assert_eq!(uname.as_deref(), Some("Linux x86_64"));
                assert!(binary_present_but_broken);
            }
            other => panic!("expected Reachable, got {other:?}"),
        }
    }

    #[test]
    fn parse_probe_stdout_broken_marker_from_exec_failure_is_broken() {
        let payload = "UNAME: Linux x86_64\nCMR: BROKEN\n";
        match parse_probe_stdout(payload) {
            ProbeOutcome::Reachable {
                codemux_remote_version,
                uname,
                binary_present_but_broken,
            } => {
                assert!(codemux_remote_version.is_none());
                assert_eq!(uname.as_deref(), Some("Linux x86_64"));
                assert!(binary_present_but_broken);
            }
            other => panic!("expected Reachable, got {other:?}"),
        }
    }

    #[test]
    fn parse_probe_stdout_handles_missing_lines() {
        let outcome = parse_probe_stdout("");
        match outcome {
            ProbeOutcome::Reachable {
                codemux_remote_version,
                uname,
                binary_present_but_broken,
            } => {
                assert!(codemux_remote_version.is_none());
                assert!(uname.is_none());
                assert!(!binary_present_but_broken);
            }
            other => panic!("expected Reachable, got {other:?}"),
        }
    }
}
