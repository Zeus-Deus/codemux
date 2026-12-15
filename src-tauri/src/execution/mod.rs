//! Environment hygiene for child processes spawned by Codemux.
//!
//! Internal helpers strip desktop-session variables and add neutralizers so
//! background CLI work cannot accidentally open windows on the user's host
//! desktop. This is best-effort process hygiene, not a security boundary.

/// Make native per-user CLI installs visible to every Windows agent surface.
/// Call before starting the async runtime. Installers cannot update a running
/// desktop's environment, so include this directory even before it exists.
pub fn initialize_user_cli_path() {
    #[cfg(windows)]
    if let Some(profile) = std::env::var_os("USERPROFILE").filter(|value| !value.is_empty()) {
        if let Ok(path) = user_cli_path(
            std::path::Path::new(&profile),
            std::env::var_os("PATH").as_deref(),
        ) {
            std::env::set_var("PATH", path);
        }
    }
}

#[cfg(any(windows, test))]
fn user_cli_path(
    profile: &std::path::Path,
    current: Option<&std::ffi::OsStr>,
) -> Result<std::ffi::OsString, std::env::JoinPathsError> {
    let local_bin = profile.join(".local").join("bin");
    let paths = current.map(std::env::split_paths).into_iter().flatten();
    std::env::join_paths(std::iter::once(local_bin.clone()).chain(paths.filter(|path| {
        !path.as_os_str().to_string_lossy().eq_ignore_ascii_case(&local_bin.to_string_lossy())
    })))
}

/// Environment variable keys that leak host-display access to a child process.
///
/// Clearing these stops well-behaved GTK/Qt/Xlib/Wayland/DBus clients from
/// finding the user's desktop. A determined child can still probe socket paths
/// directly, so callers must not treat this as sandboxing.
pub fn gui_env_keys() -> &'static [&'static str] {
    &[
        "DISPLAY",
        "XAUTHORITY",
        "WAYLAND_DISPLAY",
        "WAYLAND_SOCKET",
        "DBUS_SESSION_BUS_ADDRESS",
        "XDG_SESSION_TYPE",
        "XDG_CURRENT_DESKTOP",
        "XDG_SESSION_DESKTOP",
        "DESKTOP_SESSION",
        "GNOME_DESKTOP_SESSION_ID",
        "HYPRLAND_INSTANCE_SIGNATURE",
        "HYPRCURSOR_THEME",
        "HYPRCURSOR_SIZE",
        "AQ_DRM_DEVICES",
        "SWAYSOCK",
        "GDK_BACKEND",
        "QT_QPA_PLATFORM",
        "QT_QPA_PLATFORMTHEME",
        "CLUTTER_BACKEND",
        "SDL_VIDEODRIVER",
        "NIXOS_OZONE_WL",
        "MOZ_ENABLE_WAYLAND",
        "MOZ_X11_EGL",
        "GTK_USE_PORTAL",
        "DESKTOP_STARTUP_ID",
    ]
}

/// Neutralizers applied after the desktop-session variables are stripped.
///
/// These close common escape hatches that unsetting display variables alone
/// does not cover: browser handoff, D-Bus autolaunch, desktop-specific
/// `xdg-open` routing, portals, gio VFS activation, and accessibility buses.
pub fn gui_env_overrides() -> &'static [(&'static str, &'static str)] {
    &[
        ("BROWSER", "true"),
        ("MOZ_NO_REMOTE", "1"),
        ("DBUS_SESSION_BUS_ADDRESS", "unix:path=/dev/null"),
        ("XDG_CURRENT_DESKTOP", "X-Generic"),
        ("DE", "generic"),
        ("GTK_USE_PORTAL", "0"),
        ("GIO_USE_VFS", "local"),
        ("NO_AT_BRIDGE", "1"),
    ]
}

pub fn sanitize_gui_env_std(cmd: &mut std::process::Command) {
    for key in gui_env_keys() {
        cmd.env_remove(key);
    }
    for (key, value) in gui_env_overrides() {
        cmd.env(key, value);
    }
}

pub fn sanitize_gui_env_tokio(cmd: &mut tokio::process::Command) {
    for key in gui_env_keys() {
        cmd.env_remove(key);
    }
    for (key, value) in gui_env_overrides() {
        cmd.env(key, value);
    }
}

pub fn sanitize_gui_env_std_keep_dbus(cmd: &mut std::process::Command) {
    for key in gui_env_keys() {
        if *key != "DBUS_SESSION_BUS_ADDRESS" {
            cmd.env_remove(key);
        }
    }
    for (key, value) in gui_env_overrides() {
        if *key != "DBUS_SESSION_BUS_ADDRESS" {
            cmd.env(key, value);
        }
    }
}

const APPIMAGE_PATH_LIST_KEYS: &[&str] = &[
    "PATH",
    "LD_LIBRARY_PATH",
    "PYTHONPATH",
    "PERLLIB",
    "PERL5LIB",
    "XDG_DATA_DIRS",
    "XDG_CONFIG_DIRS",
    "GTK_PATH",
    "GSETTINGS_SCHEMA_DIR",
    "GIO_EXTRA_MODULES",
    "QT_PLUGIN_PATH",
    "GST_PLUGIN_SYSTEM_PATH",
    "GST_PLUGIN_SYSTEM_PATH_1_0",
    "GST_PLUGIN_PATH",
];

const APPIMAGE_SCALAR_KEYS: &[&str] = &[
    "PYTHONHOME",
    "GTK_EXE_PREFIX",
    "GTK_DATA_PREFIX",
    "GTK_IM_MODULE_FILE",
    "GDK_PIXBUF_MODULE_FILE",
    "GDK_PIXBUF_MODULEDIR",
    "GCONV_PATH",
    "APPDIR",
];

/// Bookkeeping variables AppRun exports that describe the *launch*, not a path.
///
/// `APPIMAGE` points at the `.AppImage` file (outside the AppDir), `OWD` at the
/// launch directory, `ARGV0` at the invoked name. None are AppDir-rooted, so
/// they need an unconditional rule: if we are running from an AppImage at all,
/// a child has no business seeing them and tools that probe `APPIMAGE` to
/// detect a bundle should conclude "not bundled".
const APPIMAGE_MARKER_KEYS: &[&str] = &["APPIMAGE", "APPIMAGE_UUID", "ARGV0", "OWD"];

/// Variables AppRun *overwrites* with a value it computes for itself.
///
/// Unlike the scalar class these are not AppDir-rooted, so there is no prefix
/// to test — but there is also nothing of the user's left in them: whatever
/// they held before launch was clobbered. The GTK theme pair is the concrete
/// case (`linuxdeploy-plugin-gtk.sh` sets `GTK_THEME="$APPIMAGE_GTK_THEME"`
/// with the comment "Custom themes are broken"), which otherwise forces every
/// GTK program started from a Codemux terminal to `Adwaita:dark` regardless of
/// the user's desktop theme.
const APPIMAGE_OVERWRITTEN_KEYS: &[&str] = &["GTK_THEME", "APPIMAGE_GTK_THEME"];

/// Variables AppRun sets to a fixed literal, removed only when still that
/// literal.
///
/// Strictly speaking AppRun clobbers these too, so an unconditional rule would
/// also be correct — the value match is cheap insurance in case a future AppRun
/// stops setting them and a user value shows through instead.
///
/// - `GDK_BACKEND=x11` (the GTK plugin's Wayland-crash workaround) forces every
///   GTK child of a terminal through XWayland on a Wayland session.
/// - `PYTHONDONTWRITEBYTECODE=1` (set by the AppImage runtime) silently changes
///   how the user's `python3` behaves.
///
/// `GDK_BACKEND` is also in [`gui_env_keys`], which covers backend helpers;
/// this entry is what closes the same hole for interactive terminals.
const APPIMAGE_FIXED_VALUE_KEYS: &[(&str, &str)] =
    &[("GDK_BACKEND", "x11"), ("PYTHONDONTWRITEBYTECODE", "1")];

fn appdir_root() -> Option<String> {
    std::env::var("APPDIR")
        .ok()
        .map(|v| v.trim_end_matches('/').to_string())
        .filter(|v| !v.is_empty())
}

fn is_under_appdir(value: &str, appdir: &str) -> bool {
    value == appdir || value.starts_with(&format!("{appdir}/"))
}

/// Compute the child-environment fixups needed to undo AppRun's rewrites.
///
/// Returns `(key, Some(value))` to overwrite and `(key, None)` to remove.
/// Empty when not running from an AppImage, so every call site is a no-op on
/// normal installs.
pub fn appimage_env_fixups() -> Vec<(String, Option<String>)> {
    let Some(appdir) = appdir_root() else {
        return Vec::new();
    };
    compute_appimage_fixups(&appdir, |key| std::env::var(key).ok())
}

/// Pure core of [`appimage_env_fixups`], parameterized on the environment.
///
/// Split out so the rules are unit-testable without mutating the process
/// environment, which is both racy across parallel tests and `unsafe`.
fn compute_appimage_fixups(
    appdir: &str,
    lookup: impl Fn(&str) -> Option<String>,
) -> Vec<(String, Option<String>)> {
    let mut fixups = Vec::new();

    for key in APPIMAGE_PATH_LIST_KEYS {
        let Some(value) = lookup(key) else { continue };
        let original: Vec<&str> = value.split(':').collect();
        let kept: Vec<&str> = original
            .iter()
            .copied()
            .filter(|entry| !entry.is_empty() && !is_under_appdir(entry, appdir))
            .collect();
        if kept.len() == original.len() {
            continue;
        }
        if kept.is_empty() {
            fixups.push(((*key).to_string(), None));
        } else {
            fixups.push(((*key).to_string(), Some(kept.join(":"))));
        }
    }

    for key in APPIMAGE_SCALAR_KEYS {
        let Some(value) = lookup(key) else { continue };
        if is_under_appdir(&value, appdir) {
            fixups.push(((*key).to_string(), None));
        }
    }

    for key in APPIMAGE_MARKER_KEYS.iter().chain(APPIMAGE_OVERWRITTEN_KEYS) {
        if lookup(key).is_some() {
            fixups.push(((*key).to_string(), None));
        }
    }

    for (key, apprun_value) in APPIMAGE_FIXED_VALUE_KEYS {
        if lookup(key).as_deref() == Some(*apprun_value) {
            fixups.push(((*key).to_string(), None));
        }
    }

    fixups
}

/// `PATH` as a child should see it: AppDir `bin` entries removed.
///
/// Call sites that build a child `PATH` (shim injection) must start from this
/// rather than the raw process `PATH`, otherwise they re-introduce the AppDir
/// entries the sanitizers just dropped.
pub fn sanitized_child_path() -> String {
    let raw = std::env::var("PATH").unwrap_or_default();
    match appdir_root() {
        Some(appdir) => strip_appdir_from_path_list(&raw, &appdir),
        None => raw,
    }
}

fn strip_appdir_from_path_list(raw: &str, appdir: &str) -> String {
    raw.split(':')
        .filter(|entry| !entry.is_empty() && !is_under_appdir(entry, appdir))
        .collect::<Vec<_>>()
        .join(":")
}

pub fn sanitize_appimage_env_pty(cmd: &mut portable_pty::CommandBuilder) {
    for (key, value) in appimage_env_fixups() {
        match value {
            Some(value) => cmd.env(key, value),
            None => cmd.env_remove(key),
        }
    }
}

pub fn sanitize_appimage_env_std(cmd: &mut std::process::Command) {
    for (key, value) in appimage_env_fixups() {
        match value {
            Some(value) => {
                cmd.env(key, value);
            }
            None => {
                cmd.env_remove(key);
            }
        }
    }
}

pub fn sanitize_appimage_env_tokio(cmd: &mut tokio::process::Command) {
    for (key, value) in appimage_env_fixups() {
        match value {
            Some(value) => {
                cmd.env(key, value);
            }
            None => {
                cmd.env_remove(key);
            }
        }
    }
}

/// Construct a `std::process::Command` for a **host** binary, pre-sanitized.
///
/// Prefer this over `std::process::Command::new` anywhere Codemux shells out to
/// a program that belongs to the user's system (`git`, `gh`, `sh`, their
/// editor) rather than to our own bundle. Under an AppImage, a raw
/// `Command::new` inherits AppRun's `LD_LIBRARY_PATH` and the child links
/// against our bundled libraries — `git` is a live example, failing with
/// "libpcre2-8.so.0: no version information available".
///
/// Constructor form (rather than a `&mut` sanitizer) so it drops into builder
/// chains like `host_command("git").args(..).output()`. Explicit `.env()` calls
/// made afterwards still win, which is intended.
///
/// This is orthogonal to the GUI sanitizers: it touches only loader/toolkit
/// path variables, never `DISPLAY`/`WAYLAND_DISPLAY`, so it is safe even at
/// sites that must keep the desktop environment (e.g. launching an editor).
pub fn host_command(program: impl AsRef<std::ffi::OsStr>) -> std::process::Command {
    let mut cmd = std::process::Command::new(program);
    sanitize_appimage_env_std(&mut cmd);
    cmd
}

pub fn host_command_tokio(program: impl AsRef<std::ffi::OsStr>) -> tokio::process::Command {
    let mut cmd = tokio::process::Command::new(program);
    sanitize_appimage_env_tokio(&mut cmd);
    cmd
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::ffi::OsStr;

    #[test]
    fn user_cli_path_finds_installs_with_spaces_without_changing_other_entries() {
        let profile = std::path::Path::new("User profile with spaces");
        let other = std::path::Path::new("existing-tools");
        let current = std::env::join_paths([other]).unwrap();
        let actual = user_cli_path(profile, Some(&current)).unwrap();
        assert_eq!(
            std::env::split_paths(&actual).collect::<Vec<_>>(),
            [profile.join(".local/bin"), other.to_path_buf()]
        );
        assert_eq!(user_cli_path(profile, Some(&actual)).unwrap(), actual);
    }

    #[test]
    fn user_cli_path_includes_directory_before_any_cli_is_installed() {
        let root = tempfile::tempdir().unwrap();
        let path = user_cli_path(root.path(), None).unwrap();
        let local_bin = root.path().join(".local/bin");
        assert!(!local_bin.exists());
        assert_eq!(std::env::split_paths(&path).collect::<Vec<_>>(), [local_bin]);
    }

    #[test]
    fn gui_env_keys_cover_common_escape_hatches() {
        let keys = gui_env_keys();
        for expected in [
            "DISPLAY",
            "XAUTHORITY",
            "WAYLAND_DISPLAY",
            "WAYLAND_SOCKET",
            "DBUS_SESSION_BUS_ADDRESS",
            "XDG_CURRENT_DESKTOP",
            "HYPRLAND_INSTANCE_SIGNATURE",
            "MOZ_ENABLE_WAYLAND",
            "NIXOS_OZONE_WL",
            "DESKTOP_STARTUP_ID",
        ] {
            assert!(keys.contains(&expected), "missing GUI env key {expected}");
        }
    }

    #[test]
    fn gui_env_overrides_neutralize_browser_and_dbus() {
        let map: std::collections::HashMap<_, _> =
            gui_env_overrides().iter().copied().collect();
        assert_eq!(map.get("BROWSER").copied(), Some("true"));
        assert_eq!(map.get("MOZ_NO_REMOTE").copied(), Some("1"));
        assert_eq!(
            map.get("DBUS_SESSION_BUS_ADDRESS").copied(),
            Some("unix:path=/dev/null")
        );
        assert_eq!(map.get("XDG_CURRENT_DESKTOP").copied(), Some("X-Generic"));
        assert_eq!(map.get("GTK_USE_PORTAL").copied(), Some("0"));
    }

    #[test]
    fn strict_sanitizer_strips_display_and_overrides_bus() {
        let mut cmd = std::process::Command::new("true");
        sanitize_gui_env_std(&mut cmd);
        let envs: Vec<(&OsStr, Option<&OsStr>)> = cmd.get_envs().collect();

        let display = envs
            .iter()
            .find(|(key, _)| *key == OsStr::new("DISPLAY"))
            .expect("DISPLAY mutation");
        assert_eq!(display.1, None);

        let bus = envs
            .iter()
            .find(|(key, _)| *key == OsStr::new("DBUS_SESSION_BUS_ADDRESS"))
            .expect("D-Bus override");
        assert_eq!(bus.1, Some(OsStr::new("unix:path=/dev/null")));
    }

    const APPDIR: &str = "/tmp/.mount_codemuAfDPIN";

    fn env_of<'a>(pairs: &'a [(&'a str, &'a str)]) -> impl Fn(&str) -> Option<String> + 'a {
        move |key| {
            pairs
                .iter()
                .find(|(k, _)| *k == key)
                .map(|(_, v)| (*v).to_string())
        }
    }

    fn fixup<'a>(
        fixups: &'a [(String, Option<String>)],
        key: &str,
    ) -> Option<&'a Option<String>> {
        fixups.iter().find(|(k, _)| k == key).map(|(_, v)| v)
    }

    #[test]
    fn appimage_fixups_drop_apprun_only_library_path() {
        let ld = "/tmp/.mount_codemuAfDPIN/usr/lib/:\
                  /tmp/.mount_codemuAfDPIN/usr/lib/x86_64-linux-gnu/:\
                  /tmp/.mount_codemuAfDPIN/lib/:";
        let fixups = compute_appimage_fixups(APPDIR, env_of(&[("LD_LIBRARY_PATH", ld)]));
        assert_eq!(
            fixup(&fixups, "LD_LIBRARY_PATH"),
            Some(&None),
            "an all-AppDir LD_LIBRARY_PATH must be removed outright, not emptied"
        );
    }

    #[test]
    fn appimage_fixups_preserve_user_entries_in_mixed_path() {
        let path = "/tmp/.mount_codemuAfDPIN/usr/bin/:\
                    /tmp/.mount_codemuAfDPIN/bin/:\
                    /home/zeus/.local/bin:/usr/bin";
        let fixups = compute_appimage_fixups(APPDIR, env_of(&[("PATH", path)]));
        assert_eq!(
            fixup(&fixups, "PATH"),
            Some(&Some("/home/zeus/.local/bin:/usr/bin".to_string()))
        );
    }

    #[test]
    fn appimage_fixups_ignore_env_with_no_appdir_entries() {
        let fixups = compute_appimage_fixups(
            APPDIR,
            env_of(&[
                ("LD_LIBRARY_PATH", "/opt/mylibs:/usr/local/lib"),
                ("PYTHONHOME", "/home/zeus/venv"),
            ]),
        );
        assert!(
            fixups.is_empty(),
            "user-owned values must not be touched, got {fixups:?}"
        );
    }

    #[test]
    fn appimage_fixups_remove_appdir_rooted_scalars() {
        let fixups = compute_appimage_fixups(
            APPDIR,
            env_of(&[
                ("PYTHONHOME", "/tmp/.mount_codemuAfDPIN/usr/"),
                (
                    "GDK_PIXBUF_MODULE_FILE",
                    "/tmp/.mount_codemuAfDPIN//usr/lib/x86_64-linux-gnu/gdk-pixbuf-2.0/2.10.0/loaders.cache",
                ),
            ]),
        );
        assert_eq!(fixup(&fixups, "PYTHONHOME"), Some(&None));
        assert_eq!(
            fixup(&fixups, "GDK_PIXBUF_MODULE_FILE"),
            Some(&None),
            "doubled-slash AppRun paths must still be recognized as AppDir-rooted"
        );
    }

    #[test]
    fn appimage_fixups_remove_launch_markers_outside_appdir() {
        // APPIMAGE points at the .AppImage file, which is NOT under APPDIR, so
        // it needs the unconditional rule rather than the prefix test.
        let fixups = compute_appimage_fixups(
            APPDIR,
            env_of(&[("APPIMAGE", "/home/zeus/Downloads/codemux_0.17.0_amd64.AppImage")]),
        );
        assert_eq!(fixup(&fixups, "APPIMAGE"), Some(&None));
    }

    #[test]
    fn appimage_fixups_drop_empty_path_entries_uniformly() {
        let fixups = compute_appimage_fixups(
            APPDIR,
            env_of(&[("PYTHONPATH", "/opt/py::/usr/lib/py:")]),
        );
        assert_eq!(
            fixup(&fixups, "PYTHONPATH"),
            Some(&Some("/opt/py:/usr/lib/py".to_string())),
            "empty entries must be dropped whether or not an AppDir entry was present"
        );
    }

    #[test]
    fn appimage_fixups_leave_ld_preload_alone() {
        let fixups = compute_appimage_fixups(
            APPDIR,
            env_of(&[("LD_PRELOAD", "/opt/a.so /opt/b.so")]),
        );
        assert!(
            fixup(&fixups, "LD_PRELOAD").is_none(),
            "LD_PRELOAD must not be rewritten, got {fixups:?}"
        );
    }

    #[test]
    fn appimage_fixups_drop_apprun_toolkit_overrides() {
        // AppRun clobbers the GTK theme pair and pins GDK_BACKEND/python's
        // bytecode flag. Left in place they force every GTK child of a
        // terminal to Adwaita:dark through XWayland.
        let fixups = compute_appimage_fixups(
            APPDIR,
            env_of(&[
                ("GTK_THEME", "Adwaita:dark"),
                ("APPIMAGE_GTK_THEME", "Adwaita:dark"),
                ("GDK_BACKEND", "x11"),
                ("PYTHONDONTWRITEBYTECODE", "1"),
            ]),
        );
        for key in [
            "GTK_THEME",
            "APPIMAGE_GTK_THEME",
            "GDK_BACKEND",
            "PYTHONDONTWRITEBYTECODE",
        ] {
            assert_eq!(fixup(&fixups, key), Some(&None), "{key} must be removed");
        }
    }

    #[test]
    fn appimage_fixups_keep_fixed_value_keys_with_other_values() {
        let fixups = compute_appimage_fixups(
            APPDIR,
            env_of(&[
                ("GDK_BACKEND", "wayland"),
                ("PYTHONDONTWRITEBYTECODE", "0"),
            ]),
        );
        assert!(
            fixups.is_empty(),
            "non-AppRun values must survive, got {fixups:?}"
        );
    }

    #[test]
    fn appimage_fixups_are_empty_without_appdir() {
        // The whole feature is gated on APPDIR: on a distro package (AUR,
        // .deb, .rpm) there is no AppDir and every call site must be a no-op.
        // Only assert when this test process genuinely has no APPDIR — the
        // suite may itself be run from an AppImage-launched terminal.
        if appdir_root().is_none() {
            assert!(
                appimage_env_fixups().is_empty(),
                "with no APPDIR set, fixups must be empty"
            );
            assert_eq!(
                sanitized_child_path(),
                std::env::var("PATH").unwrap_or_default(),
                "with no APPDIR set, PATH must pass through untouched"
            );
        }
    }

    #[test]
    fn sanitized_path_is_identity_when_no_appdir_entries() {
        let raw = "/home/zeus/.local/bin:/usr/bin:/bin";
        assert_eq!(strip_appdir_from_path_list(raw, APPDIR), raw);
    }

    #[test]
    fn sanitized_path_drops_appdir_bins() {
        let raw = "/tmp/.mount_codemuAfDPIN/usr/bin/:/usr/bin:/tmp/.mount_codemuAfDPIN/bin/:/bin";
        assert_eq!(strip_appdir_from_path_list(raw, APPDIR), "/usr/bin:/bin");
    }

    #[test]
    fn appdir_prefix_match_is_not_a_bare_substring_match() {
        assert!(!is_under_appdir("/tmp/.mount_codemuAfDPIN-other/lib", APPDIR));
        assert!(is_under_appdir("/tmp/.mount_codemuAfDPIN/usr/lib", APPDIR));
        assert!(is_under_appdir(APPDIR, APPDIR));
    }

    #[test]
    fn keep_dbus_sanitizer_preserves_bus_and_strips_display() {
        let mut cmd = std::process::Command::new("true");
        sanitize_gui_env_std_keep_dbus(&mut cmd);
        let envs: Vec<(&OsStr, Option<&OsStr>)> = cmd.get_envs().collect();

        assert!(!envs
            .iter()
            .any(|(key, _)| *key == OsStr::new("DBUS_SESSION_BUS_ADDRESS")));
        let display = envs
            .iter()
            .find(|(key, _)| *key == OsStr::new("DISPLAY"))
            .expect("DISPLAY mutation");
        assert_eq!(display.1, None);
        let browser = envs
            .iter()
            .find(|(key, _)| *key == OsStr::new("BROWSER"))
            .expect("BROWSER override");
        assert_eq!(browser.1, Some(OsStr::new("true")));
    }
}
