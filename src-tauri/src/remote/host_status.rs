use std::path::PathBuf;
use std::time::{Duration, Instant};

use serde::Serialize;

pub const SKIP_DISK_ENV: &str = "CODEMUX_SKIP_DISK";

pub const DISK_WALK_BUDGET: Duration = Duration::from_secs(6);

const HEALTH_TIMEOUT: Duration = Duration::from_millis(1500);

#[derive(Debug, Clone, Serialize, PartialEq, Eq)]
pub struct HostStatusReport {
    pub disk_bytes: Option<u64>,
    pub remote_control_serving: bool,
}

pub fn skip_disk_requested() -> bool {
    std::env::var(SKIP_DISK_ENV).map(|v| v == "1").unwrap_or(false)
}

pub fn collect(workspace_paths: Vec<PathBuf>, skip_disk: bool) -> HostStatusReport {
    let disk_bytes = if skip_disk {
        None
    } else {
        crate::fs_size::total_size_bounded(
            workspace_paths,
            Some(Instant::now() + DISK_WALK_BUDGET),
        )
    };
    HostStatusReport {
        disk_bytes,
        remote_control_serving: remote_control_serving(),
    }
}

fn remote_control_serving() -> bool {
    health_answers(&format!(
        "http://127.0.0.1:{}/api/health",
        crate::web_remote::DEFAULT_PORT
    )) || unit_active(crate::web_remote::connect::UNIT_NAME)
}

fn health_answers(url: &str) -> bool {
    let client = match reqwest::blocking::Client::builder()
        .timeout(HEALTH_TIMEOUT)
        .build()
    {
        Ok(c) => c,
        Err(_) => return false,
    };
    client
        .get(url)
        .send()
        .map(|r| r.status().is_success())
        .unwrap_or(false)
}

fn unit_active(unit: &str) -> bool {
    std::process::Command::new("systemctl")
        .args(["--user", "is-active", unit])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .map(|o| o.status.success() && String::from_utf8_lossy(&o.stdout).trim() == "active")
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn report_serializes_to_the_envelope_field_names() {
        let report = HostStatusReport {
            disk_bytes: None,
            remote_control_serving: false,
        };
        let json = serde_json::to_string(&report).unwrap();
        assert_eq!(json, r#"{"disk_bytes":null,"remote_control_serving":false}"#);
    }

    #[test]
    fn skip_disk_yields_null_without_walking() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("f"), b"12345").unwrap();
        let report = collect(vec![dir.path().to_path_buf()], true);
        assert_eq!(report.disk_bytes, None);
    }

    #[test]
    fn walk_sums_registered_paths() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("f"), b"12345").unwrap();
        let report = collect(vec![dir.path().to_path_buf()], false);
        assert_eq!(report.disk_bytes, Some(5));
    }

    #[test]
    fn health_probe_against_closed_port_is_false_quickly() {
        let port = {
            let l = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
            l.local_addr().unwrap().port()
        };
        let started = Instant::now();
        assert!(!health_answers(&format!("http://127.0.0.1:{port}/api/health")));
        assert!(started.elapsed() < Duration::from_secs(5));
    }
}
