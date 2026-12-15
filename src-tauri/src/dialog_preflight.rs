//! Preflight check for native file dialogs on Linux (issue #95).
//!
//! The dialog plugin is compiled portal-only on unix (see Cargo.toml:
//! `tauri-plugin-dialog` with `features = ["xdg-portal"]`), and the
//! underlying rfd crate falls back to spawning `zenity` when the
//! portal call fails. On minimal window-manager setups (i3, dwm, ...)
//! neither the XDG desktop portal nor zenity is guaranteed to exist.
//! When both are missing, rfd resolves the dialog to `None` — the
//! exact same value as a user cancel — and the UI silently does
//! nothing.
//!
//! This module detects that situation *before* the dialog is opened
//! so the command can return a real error that the frontend turns
//! into an actionable toast, and `codemux doctor` can print a
//! diagnosis. Non-Linux platforms always pass: their native dialogs
//! need no external services.

/// Stable, greppable marker the frontend matches on to distinguish
/// the "no backend installed" failure from any other dialog error.
/// Kept in sync with `NO_FILE_PICKER_BACKEND` in
/// `src/lib/file-dialog.ts`.
pub const NO_BACKEND_MARKER: &str = "NO_FILE_PICKER_BACKEND";

pub const INSTALL_HINT: &str = "Install xdg-desktop-portal plus a backend such as \
     xdg-desktop-portal-gtk and restart your session, or install zenity.";

#[cfg(target_os = "linux")]
pub struct FilePickerDiagnosis {
    pub portal: Result<u32, String>,
    pub zenity: Option<std::path::PathBuf>,
}

#[cfg(target_os = "linux")]
impl FilePickerDiagnosis {
    pub fn usable(&self) -> bool {
        self.portal.is_ok() || self.zenity.is_some()
    }
}

#[cfg(target_os = "linux")]
pub async fn diagnose() -> FilePickerDiagnosis {
    FilePickerDiagnosis {
        portal: portal_file_chooser_version().await,
        zenity: which::which("zenity").ok(),
    }
}

#[cfg(target_os = "linux")]
async fn portal_file_chooser_version() -> Result<u32, String> {
    use std::time::Duration;

    let probe = async {
        let connection = zbus::Connection::session()
            .await
            .map_err(|error| format!("session bus unavailable: {error}"))?;
        let proxy = zbus::Proxy::new(
            &connection,
            "org.freedesktop.portal.Desktop",
            "/org/freedesktop/portal/desktop",
            "org.freedesktop.portal.FileChooser",
        )
        .await
        .map_err(|error| format!("portal proxy setup failed: {error}"))?;
        proxy
            .get_property::<u32>("version")
            .await
            .map_err(|error| format!("FileChooser interface not provided: {error}"))
    };

    tokio::time::timeout(Duration::from_secs(4), probe)
        .await
        .map_err(|_| "timed out talking to the desktop portal".to_string())?
}

#[cfg(target_os = "linux")]
pub fn no_backend_remediation(portal_error: &str) -> String {
    let zenity_fallback =
        "Alternatively, install zenity and Codemux will use it as a fallback file picker.";

    if portal_error.contains("timed out") {
        // Reached a live session bus, but the portal never answered:
        // the service failed to activate/start. Almost always a bare
        // window-manager session that never exported its environment
        // to D-Bus, so xdg-desktop-portal comes up with no display /
        // no backend and hangs.
        format!(
            "The xdg-desktop-portal is installed but is not starting in this session. \
             This is common on minimal window managers (i3, dwm, ...) when the session \
             environment is not exported to D-Bus. Export it and make sure \
             XDG_CURRENT_DESKTOP is set, then restart Codemux \
             (see https://wiki.archlinux.org/title/XDG_Desktop_Portal#Portal_does_not_start). \
             {zenity_fallback}"
        )
    } else if portal_error.contains("session bus") {
        format!(
            "No D-Bus session bus is available, so the xdg-desktop-portal cannot run. \
             Start your session under a D-Bus session bus (for example via dbus-run-session) \
             and restart Codemux. {zenity_fallback}"
        )
    } else {
        INSTALL_HINT.to_string()
    }
}

#[cfg(target_os = "linux")]
pub enum Backend {
    Portal,
    Zenity(std::path::PathBuf),
    None(String),
}

#[cfg(target_os = "linux")]
pub async fn select_backend() -> Backend {
    let diagnosis = diagnose().await;
    if diagnosis.portal.is_ok() {
        return Backend::Portal;
    }
    let portal_error = diagnosis
        .portal
        .err()
        .unwrap_or_else(|| "portal unavailable".to_string());
    match diagnosis.zenity {
        Some(path) => {
            log::warn!(
                "desktop portal unusable ({portal_error}); falling back to zenity at {}",
                path.display()
            );
            Backend::Zenity(path)
        }
        None => {
            log::error!(
                "no file picker backend: portal probe failed ({portal_error}); zenity not on PATH"
            );
            Backend::None(no_backend_remediation(&portal_error))
        }
    }
}

pub async fn ensure_file_picker_backend() -> Result<(), String> {
    #[cfg(target_os = "linux")]
    {
        let diagnosis = diagnose().await;
        if !diagnosis.usable() {
            let portal_error = match &diagnosis.portal {
                Err(reason) => reason.clone(),
                Ok(_) => unreachable!("usable() is false, portal must be Err"),
            };
            log::error!(
                "no file picker backend: portal probe failed ({portal_error}); zenity not on PATH"
            );
            return Err(format!(
                "{NO_BACKEND_MARKER}: {}",
                no_backend_remediation(&portal_error)
            ));
        }
    }
    Ok(())
}
