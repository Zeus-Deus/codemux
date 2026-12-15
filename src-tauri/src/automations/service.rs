pub fn systemd_unit(exec_path: &str) -> String {
    format!(
        "[Unit]\n\
         Description=Codemux automation scheduler\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         ExecStart={exec_path} scheduler\n\
         Restart=always\n\
         RestartSec=10\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    )
}

pub const SYSTEMD_UNIT_NAME: &str = "codemux-scheduler.service";

/// A systemd **user** service unit for the `serve` daemon.
///
/// `exec_path` is the absolute path to the `codemux-remote` binary on
/// the host (bootstrap installs it at `~/.local/bin/codemux-remote`).
/// Installed at `~/.config/systemd/user/codemux-remote.service`, then
/// `systemctl --user enable --now codemux-remote`.
///
/// Differs from the scheduler unit:
///
/// * `Restart=on-failure` (not `always`) — the daemon exits cleanly
///   on SIGTERM, and a clean exit shouldn't trigger a restart loop.
/// * `RestartSec=5s` — tighter than the scheduler because users
///   notice when the MCP control plane is missing.
/// * `StandardError=journal` — the daemon's diagnostics go to
///   journalctl, where `journalctl --user -u codemux-remote -f`
///   can tail them.
pub fn serve_systemd_unit(exec_path: &str) -> String {
    format!(
        "[Unit]\n\
         Description=Codemux headless daemon (MCP control plane for this host)\n\
         Documentation=https://codemux.org\n\
         After=network-online.target\n\
         Wants=network-online.target\n\
         \n\
         [Service]\n\
         Type=simple\n\
         ExecStart={exec_path} serve\n\
         Restart=on-failure\n\
         RestartSec=5s\n\
         StandardOutput=null\n\
         StandardError=journal\n\
         \n\
         [Install]\n\
         WantedBy=default.target\n"
    )
}

pub const SERVE_SYSTEMD_UNIT_NAME: &str = "codemux-remote.service";

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn systemd_unit_runs_the_scheduler_subcommand() {
        let unit = systemd_unit("/home/u/.local/bin/codemux-remote");
        assert!(unit.contains("ExecStart=/home/u/.local/bin/codemux-remote scheduler"));
        assert!(unit.contains("Restart=always"));
        assert!(unit.contains("WantedBy=default.target"));
        assert!(unit.contains("Wants=network-online.target"));
    }

    #[test]
    fn serve_systemd_unit_runs_the_serve_subcommand() {
        let unit = serve_systemd_unit("/home/u/.local/bin/codemux-remote");
        assert!(unit.contains("ExecStart=/home/u/.local/bin/codemux-remote serve"));
        // Clean-exit on SIGTERM shouldn't restart — that's why it's
        // on-failure, not always.
        assert!(unit.contains("Restart=on-failure"));
        assert!(unit.contains("WantedBy=default.target"));
        assert!(unit.contains("StandardError=journal"));
        assert!(unit.contains("MCP control plane"));
    }

}
