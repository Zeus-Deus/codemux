//! OpenSSH policy for unattended, application-managed connections.

// A reused multiplex connection would skip host-key verification for this
// invocation. Leave OpenSSH's identity and host trust configuration in use.
pub(crate) const VERIFIED_HOST_ARGS: [&str; 9] = [
    "-T",
    "-o",
    "BatchMode=yes",
    "-o",
    "StrictHostKeyChecking=yes",
    "-o",
    "ForwardAgent=no",
    "-o",
    "ControlPath=none",
];

pub(crate) fn verified_command_args() -> impl Iterator<Item = &'static str> {
    VERIFIED_HOST_ARGS
        .into_iter()
        .chain(["-o", "ClearAllForwardings=yes"])
}

const PROXY_JUMP_ERROR: &str =
    "Codemux cannot verify implicit SSH ProxyJump clients. Configure a user-managed ProxyCommand instead.";

// OpenSSH uses the first proxy directive it encounters. A leading
// ProxyCommand pins the checked route and suppresses any later ProxyJump.
// `$0` names the OpenSSH client to check and run.
const CHECKED_SSH: &str = r#"
# Forwarding rules are irrelevant to route selection. OpenSSH 7.2 also
# cannot dump Unix-socket forwards safely.
config=$("$0" -G -o ClearAllForwardings=yes "$@" </dev/null) || exit 255
cr=$(printf "\r")
proxycommand=none
while IFS= read -r setting; do
    setting=${setting%"$cr"}
    case $setting in
        "proxyjump none"|"proxyjump ") ;;
        "proxyjump "*)
            echo "Codemux cannot verify implicit SSH ProxyJump clients. Configure a user-managed ProxyCommand instead." >&2
            exit 255
            ;;
        "proxycommand ") ;;
        "proxycommand "*) proxycommand=${setting#proxycommand } ;;
    esac
done <<CODEMUX_SSH_CONFIG
$config
CODEMUX_SSH_CONFIG
exec "$0" -o "ProxyCommand=$proxycommand" "$@"
"#;

#[cfg(unix)]
pub(crate) fn checked_ssh_args() -> [&'static str; 3] {
    ["-c", CHECKED_SSH, "ssh"]
}

#[cfg(unix)]
pub(crate) fn checked_ssh() -> std::process::Command {
    let mut command = crate::execution::host_command("sh");
    command.args(checked_ssh_args());
    command
}

#[cfg(unix)]
pub(crate) fn checked_ssh_tokio() -> tokio::process::Command {
    checked_ssh().into()
}

/// Run the checked route through a specific OpenSSH client.
#[cfg(unix)]
pub(crate) fn checked_ssh_program_tokio(program: &std::path::Path) -> tokio::process::Command {
    let mut command = crate::execution::host_command_tokio("sh");
    command.args(["-c", CHECKED_SSH]).arg(program);
    command
}

/// Prepare a managed SSH command for call sites shared by Unix and Windows.
pub(crate) async fn checked_ssh_with_args(
    args: &[impl AsRef<std::ffi::OsStr>],
) -> std::io::Result<tokio::process::Command> {
    #[cfg(unix)]
    {
        let mut command = checked_ssh_tokio();
        command.args(args);
        Ok(command)
    }
    #[cfg(windows)]
    {
        checked_native_ssh(args).await
    }
}

/// Pin the checked route in the actual native client used for dispatch.
/// Only the directly spawned OpenSSH process owns the guarded request.
pub(crate) async fn checked_native_ssh(
    args: &[impl AsRef<std::ffi::OsStr>],
) -> std::io::Result<tokio::process::Command> {
    use std::io::{Error, ErrorKind};
    use std::process::Stdio;

    let mut probe = tokio::process::Command::new("ssh");
    let output = tokio::time::timeout(
        std::time::Duration::from_secs(5),
        probe
            .args(["-G", "-o", "ClearAllForwardings=yes"])
            .args(args)
            .stdin(Stdio::null())
            .kill_on_drop(true)
            .output(),
    )
    .await
    .map_err(|_| Error::new(ErrorKind::TimedOut, "SSH configuration check timed out"))??;
    if !output.status.success() {
        return Err(Error::other(
            String::from_utf8_lossy(&output.stderr).into_owned(),
        ));
    }
    let config = String::from_utf8(output.stdout).map_err(Error::other)?;
    let mut proxy_command = "none";
    for line in config.lines() {
        if line
            .strip_prefix("proxyjump ")
            .is_some_and(|jump| !matches!(jump, "" | "none"))
        {
            return Err(Error::other(PROXY_JUMP_ERROR));
        }
        if let Some(value) = line
            .strip_prefix("proxycommand ")
            .filter(|value| !value.is_empty())
        {
            proxy_command = value;
        }
    }
    let mut command = tokio::process::Command::new("ssh");
    command
        .arg("-o")
        .arg(format!("ProxyCommand={proxy_command}"))
        .args(args);
    Ok(command)
}

/// The checked SSH client as an rsync remote shell. rsync parses this
/// string itself and escapes quotes by doubling them inside a quoted
/// argument. Callers append the SSH options.
#[cfg(unix)]
pub(crate) fn checked_rsync_shell() -> String {
    format!("sh -c '{}' ssh", CHECKED_SSH.replace('\'', "''"))
}

/// Single-quote a value for a POSIX or fish login shell. Write `'` and
/// `\` outside quoted runs so fish preserves the same bytes as POSIX sh.
pub fn sh_quote(value: &str) -> String {
    let mut out = String::with_capacity(value.len() + 2);
    out.push('\'');
    for c in value.chars() {
        match c {
            '\'' => out.push_str(r"'\''"),
            '\\' => out.push_str(r"'\\'"),
            c => out.push(c),
        }
    }
    out.push('\'');
    out
}

pub(crate) fn remote_sh_command(script: &str) -> String {
    format!("exec sh -c {}", sh_quote(script))
}

fn shell_quote(value: &str) -> String {
    format!("'{}'", value.replace('\'', "'\\''"))
}

fn git_ssh_command() -> String {
    format!(
        "sh -c {} ssh {}",
        shell_quote(CHECKED_SSH),
        verified_command_args().collect::<Vec<_>>().join(" ")
    )
}

const CORE_SSH_COMMAND_MIN_GIT: (u32, u32) = (2, 10);

fn supports_core_ssh_command(command: &std::process::Command) -> std::io::Result<bool> {
    let output = config_command(command).arg("--version").output()?;
    let version = String::from_utf8_lossy(&output.stdout);
    let release = version.strip_prefix("git version ").and_then(|version| {
        let mut parts = version.trim_end().split('.');
        Some((parts.next()?.parse().ok()?, parts.next()?.parse().ok()?))
    });
    Ok(output.status.success() && release.is_some_and(|v| v >= CORE_SSH_COMMAND_MIN_GIT))
}

fn command_env(command: &std::process::Command, key: &str) -> Option<std::ffi::OsString> {
    if let Some((_, value)) = command.get_envs().find(|(name, _)| *name == key) {
        return value.map(std::ffi::OsStr::to_owned);
    }
    std::env::var_os(key)
}

fn config_command(command: &std::process::Command) -> std::process::Command {
    let mut git = crate::git::git_command();
    if let Some(dir) = command.get_current_dir() {
        git.current_dir(dir);
    }
    // Some callers select the checkout with a leading Git -C.
    let mut args = command.get_args();
    while args.next().is_some_and(|arg| arg == "-C") {
        if let Some(directory) = args.next() {
            git.arg("-C").arg(directory);
        }
    }
    for (key, value) in command.get_envs() {
        match value {
            Some(value) => {
                git.env(key, value);
            }
            None => {
                git.env_remove(key);
            }
        }
    }
    git.env_remove("GIT_CONFIG");
    git
}

fn git_config_error(output: &std::process::Output) -> std::io::Error {
    let stderr = String::from_utf8_lossy(&output.stderr);
    std::io::Error::other(format!(
        "Git config exited with {}: {}",
        output.status,
        stderr.trim()
    ))
}

fn system_git_config(
    command: &std::process::Command,
) -> std::io::Result<Option<std::path::PathBuf>> {
    use std::io::{Error, ErrorKind};
    use std::path::PathBuf;

    if let Some(disabled) = command_env(command, "GIT_CONFIG_NOSYSTEM") {
        let disabled = disabled.to_string_lossy().to_ascii_lowercase();
        let skip = match disabled.as_str() {
            "" | "false" | "no" | "off" => false,
            "true" | "yes" | "on" => true,
            value => value.parse::<i64>().map(|value| value != 0).map_err(|_| {
                Error::new(
                    ErrorKind::InvalidInput,
                    "Invalid Git GIT_CONFIG_NOSYSTEM setting",
                )
            })?,
        };
        if skip {
            return Ok(None);
        }
    }

    // Ask Git which file it actually read. --no-includes keeps the first
    // origin at the system file itself, including on older Git versions.
    let output = config_command(command)
        .env("LC_ALL", "C")
        .args([
            "config",
            "--system",
            "--no-includes",
            "--show-origin",
            "--null",
            "--list",
        ])
        .output()?;
    if !output.status.success() {
        if String::from_utf8_lossy(&output.stderr).contains("No such file or directory") {
            return Ok(None);
        }
        return Err(git_config_error(&output));
    }
    if output.stdout.is_empty() {
        return Ok(None);
    }
    let Some(path) = output
        .stdout
        .split(|byte| *byte == 0)
        .next()
        .and_then(|origin| origin.strip_prefix(b"file:"))
    else {
        return Err(Error::new(
            ErrorKind::InvalidData,
            "Git did not report a system config file",
        ));
    };
    #[cfg(unix)]
    let path = {
        use std::os::unix::ffi::OsStrExt;
        PathBuf::from(std::ffi::OsStr::from_bytes(path))
    };
    #[cfg(not(unix))]
    let path = PathBuf::from(std::str::from_utf8(path).map_err(Error::other)?);
    if path.has_root() {
        return Ok(Some(path));
    }
    let mut base = command
        .get_current_dir()
        .map_or_else(std::env::current_dir, |dir| std::path::absolute(dir))?;
    let mut args = command.get_args();
    while args.next().is_some_and(|arg| arg == "-C") {
        if let Some(directory) = args.next().filter(|directory| !directory.is_empty()) {
            base = base.join(directory);
        }
    }
    Ok(Some(base.join(path)))
}

/// Add a system-scope default before the user's system config. Git can
/// still resolve higher-priority config in the destination during clone.
/// Only the data file is temporary; Git invokes the policy through its shell.
pub(crate) fn unattended_git(
    command: &mut std::process::Command,
    clone_destination: Option<&std::path::Path>,
) -> std::io::Result<Option<tempfile::TempDir>> {
    command.env("GIT_TERMINAL_PROMPT", "0");
    if command_env(command, "GIT_SSH").is_some()
        || command_env(command, "GIT_SSH_COMMAND").is_some()
    {
        return Ok(None);
    }
    let temp_root = std::path::absolute(std::env::temp_dir())?;
    let mut builder = tempfile::Builder::new();
    builder.prefix("codemux-git-config-");
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        builder.permissions(std::fs::Permissions::from_mode(0o700));
    }
    let directory = builder.tempdir_in(temp_root)?;
    let config = directory.path().join("config");
    let write_config = |name: &str, value: &std::ffi::OsStr| -> std::io::Result<()> {
        let output = config_command(command)
            .arg("config")
            .arg("--file")
            .arg(&config)
            .arg("--add")
            .arg(name)
            .arg(value)
            .output()?;
        if !output.status.success() {
            return Err(git_config_error(&output));
        }
        Ok(())
    };
    let transport = git_ssh_command();
    write_config("core.sshCommand", transport.as_ref())?;
    // Older Git versions can ignore GIT_CONFIG_SYSTEM. Confirm the
    // overlay is active before making it the default.
    let check = config_command(command)
        .env("GIT_CONFIG_SYSTEM", &config)
        .env_remove("GIT_CONFIG_NOSYSTEM")
        .args([
            "config",
            "--system",
            "--no-includes",
            "--get",
            "core.sshCommand",
        ])
        .output()?;
    if !check.status.success() || String::from_utf8_lossy(&check.stdout).trim_end() != transport {
        legacy_git_ssh(command, clone_destination, directory.path(), &transport)?;
        return Ok(Some(directory));
    }
    if let Some(system) = system_git_config(command)? {
        write_config("include.path", system.as_os_str())?;
    }
    command
        .env("GIT_CONFIG_SYSTEM", config)
        .env_remove("GIT_CONFIG_NOSYSTEM");
    Ok(Some(directory))
}

fn legacy_git_ssh(
    command: &mut std::process::Command,
    clone_destination: Option<&std::path::Path>,
    policy_dir: &std::path::Path,
    default_ssh: &str,
) -> std::io::Result<()> {
    // Clients predating GIT_SSH_COMMAND must still fail closed. Git also
    // uses this path if a preflighted core.sshCommand is later removed.
    command.env("GIT_SSH", policy_dir.join("ssh-requires-git-2.3"));
    // Git before 2.10 can read core.sshCommand but does not use it for SSH.
    if !supports_core_ssh_command(command)? {
        command.env("GIT_SSH_COMMAND", default_ssh);
        return Ok(());
    }
    let clone_git_dir = clone_destination.map(|destination| destination.join(".git"));
    let mut query = config_command(command);
    if let Some(git_dir) = &clone_git_dir {
        // A clone ignores the source checkout's local configuration.
        query.arg("--git-dir").arg(git_dir);
    }
    let configured = query
        .args(["config", "--get", "core.sshCommand"])
        .stdout(std::process::Stdio::null())
        .output()?;
    match configured.status.code() {
        // core.sshCommand takes precedence over GIT_SSH. Let Git inspect
        // the actual command to select its argument dialect.
        Some(0) => return Ok(()),
        Some(1) => {}
        _ => return Err(git_config_error(&configured)),
    }
    let invocation_dir = command
        .get_current_dir()
        .map_or_else(std::env::current_dir, std::path::absolute)?;
    // Git prepends its exec path to transport subprocesses' PATH, where
    // another git may be installed with different configuration support.
    let git = which::which_in(
        command.get_program(),
        command_env(command, "PATH"),
        invocation_dir,
    )
    .map_err(std::io::Error::other)?;
    #[cfg(windows)]
    let git = git.to_string_lossy().replace('\\', "/");
    command.env("CODEMUX_GIT_CONFIG_PROGRAM", git);
    // Git runs this only for SSH transports. A clone's .git directory
    // exists by then, so its conditional config can still select an
    // explicit SSH command. A custom dialect uses Git's ssh.variant
    // setting to select the arguments passed to this wrapper.
    let config = if let Some(git_dir) = clone_git_dir {
        command.env("CODEMUX_GIT_CLONE_CONFIG", git_dir);
        r#""$CODEMUX_GIT_CONFIG_PROGRAM" --git-dir "$CODEMUX_GIT_CLONE_CONFIG" config --get core.sshCommand"#
    } else {
        r#""$CODEMUX_GIT_CONFIG_PROGRAM" config --get core.sshCommand"#
    };
    let script = format!(
        r#"
override=$(unset GIT_CONFIG; {config})
status=$?
unset GIT_SSH GIT_SSH_COMMAND CODEMUX_GIT_CLONE_CONFIG CODEMUX_GIT_CONFIG_PROGRAM
case $status in
    0)
        [ -n "$override" ] || exit 1
        exec sh -c "$override \"\$@\"" codemux-git-ssh "$@"
        ;;
    1) exec {default_ssh} "$@" ;;
    *) exit 1 ;;
esac
"#
    );
    command.env(
        "GIT_SSH_COMMAND",
        format!("sh -c {} codemux-git-ssh", shell_quote(&script)),
    );
    Ok(())
}

/// The probe runs in its current directory, so it can ask that Git
/// directly whether an owner-supplied command already applies there.
pub(crate) fn unattended_git_script(command: &str) -> String {
    let transport = shell_quote(&git_ssh_command());
    let (minimum_major, minimum_minor) = CORE_SSH_COMMAND_MIN_GIT;
    format!(
        r#"export GIT_TERMINAL_PROMPT=0
git_supports_core_ssh_command() {{
    version=$(git --version) || return 1
    case $version in
        'git version '*.*) version=${{version#git version }} ;;
        *) return 1 ;;
    esac
    major=${{version%%.*}}
    remaining=${{version#*.}}
    minor=${{remaining%%.*}}
    case $major in ''|*[!0-9]*) return 1 ;; esac
    case $minor in ''|*[!0-9]*) return 1 ;; esac
    [ "$major" -gt {minimum_major} ] || {{ [ "$major" -eq {minimum_major} ] && [ "$minor" -ge {minimum_minor} ]; }}
}}
if [ "${{GIT_SSH+x}}" != x ] && [ "${{GIT_SSH_COMMAND+x}}" != x ]; then
    # Refuse an unmanaged SSH fallback if Git ignores GIT_SSH_COMMAND or
    # the configured command disappears before the access check runs.
    export GIT_SSH=/dev/null
    config_status=1
    if git_supports_core_ssh_command; then
        (unset GIT_CONFIG; git config --get core.sshCommand >/dev/null)
        config_status=$?
    fi
    case $config_status in
        0) ;;
        1) export GIT_SSH_COMMAND={transport} ;;
        *) exit 1 ;;
    esac
fi
{command}
"#
    )
}

#[cfg(all(test, unix))]
mod unattended_git_tests {
    use super::*;
    use std::fs;
    use std::os::unix::fs::PermissionsExt;
    use std::path::Path;
    use std::process::Command;

    #[test]
    fn implicit_jumps_are_rejected_and_the_live_route_is_pinned() {
        let root = tempfile::tempdir().unwrap();
        let ssh = root.path().join("ssh");
        fs::write(
            &ssh,
            r#"#!/bin/sh
if [ "$1" = -G ]; then
    [ "$2" = -o ] && [ "$3" = ClearAllForwardings=yes ] || exit 2
    if [ "$FIXTURE_ROUTE" = jump ]; then
        printf 'proxyjump relay-fixture\n'
    elif [ "$FIXTURE_ROUTE" = command ]; then
        printf '%s\n' 'proxycommand user-fixture %h %p'
    fi
    exit 0
fi
expected=ProxyCommand=none
[ "$FIXTURE_ROUTE" != command ] || expected='ProxyCommand=user-fixture %h %p'
[ "$1" = -o ] && [ "$2" = "$expected" ] || exit 2
[ "$3" = -T ] || exit 2
forwarding=no
for arg do
    case $arg in
        ClearAllForwardings=yes) exit 2 ;;
        /tmp/fixture-local.sock:/tmp/fixture-remote.sock) forwarding=yes ;;
    esac
done
[ "$forwarding" = yes ] || exit 2
printf 'transport started\n'
"#,
        )
        .unwrap();
        fs::set_permissions(&ssh, fs::Permissions::from_mode(0o700)).unwrap();
        let path = std::env::join_paths(
            std::iter::once(root.path().to_owned())
                .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        let run = |route| {
            checked_ssh()
                .env("PATH", &path)
                .env("FIXTURE_ROUTE", route)
                .args(VERIFIED_HOST_ARGS)
                .args([
                    "-L",
                    "/tmp/fixture-local.sock:/tmp/fixture-remote.sock",
                    "--",
                    "destination",
                    "fixture",
                ])
                .output()
                .unwrap()
        };
        for route in ["direct", "command"] {
            let allowed = run(route);
            assert!(allowed.status.success(), "{allowed:?}");
            assert_eq!(allowed.stdout, b"transport started\n");
        }
        let denied = run("jump");
        assert_eq!(denied.status.code(), Some(255), "{denied:?}");
        assert!(denied.stdout.is_empty());
        assert!(String::from_utf8_lossy(&denied.stderr).contains(PROXY_JUMP_ERROR));
    }

    #[tokio::test]
    async fn managed_routes_preserve_the_effective_openssh_proxy_command() {
        let root = tempfile::tempdir().unwrap();
        let fixture = root.path().join("ssh_config");
        let proxy = "/bin/false %h %p 'fixture argument'";
        fs::write(
            &fixture,
            format!(
                "Host with-proxy\n  ProxyCommand {proxy}\nHost with-jump\n  ProxyJump jump-fixture\n"
            ),
        )
        .unwrap();
        // Both the preflight and live invocation use -G. This checks the
        // real parser without connecting to the destination or proxy.
        let args = |host: &'static str| ["-G", "-T", "-F", fixture.to_str().unwrap(), "--", host];
        let read_config = |output: std::process::Output| {
            assert!(output.status.success(), "{output:?}");
            String::from_utf8(output.stdout).unwrap()
        };
        let expected = format!("proxycommand {proxy}");
        let shell = read_config(checked_ssh().args(args("with-proxy")).output().unwrap());
        assert!(shell.lines().any(|line| line == expected), "{shell}");

        let denied = checked_native_ssh(&args("with-jump")).await.unwrap_err();
        assert_eq!(denied.to_string(), PROXY_JUMP_ERROR);
        let mut direct = checked_native_ssh(&args("direct")).await.unwrap();
        let mut allowed = checked_native_ssh(&args("with-proxy")).await.unwrap();
        fs::write(
            &fixture,
            "Host direct with-proxy\n  ProxyJump different-fixture\n  ProxyCommand /bin/false different-fixture\n",
        )
        .unwrap();
        let native = read_config(allowed.output().await.unwrap());
        assert!(native.lines().any(|line| line == expected), "{native}");
        let direct = read_config(direct.output().await.unwrap());
        let routes = direct.lines().filter_map(|line| {
            line.strip_prefix("proxyjump ")
                .or_else(|| line.strip_prefix("proxycommand "))
        });
        assert!(routes.into_iter().all(|route| matches!(route, "" | "none")), "{direct}");
    }

    #[test]
    fn git_before_2_10_uses_verified_ssh_even_when_core_ssh_command_is_configured() {
        if crate::test_isolation::isolated(
            "ssh_policy::unattended_git_tests::git_before_2_10_uses_verified_ssh_even_when_core_ssh_command_is_configured",
        ) {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let locate = |program| {
            let output = Command::new("sh")
                .args(["-c", "command -v \"$1\"", "fixture", program])
                .output()
                .unwrap();
            assert!(output.status.success(), "{output:?}");
            std::str::from_utf8(&output.stdout).unwrap().trim_end().to_owned()
        };
        let real_git = locate("git");
        let real_ssh = locate("ssh");
        for (file, script) in [
            (
                "git",
                r#"#!/bin/sh
if [ "$1" = --version ]; then printf 'git version 2.7.4\n'; exit 0; fi
unset GIT_CONFIG_SYSTEM
exec "$CODEMUX_FIXTURE_REAL_GIT" "$@"
"#,
            ),
            (
                "ssh",
                r#"#!/bin/sh
if [ "$1" = -G ]; then exec "$CODEMUX_FIXTURE_REAL_SSH" -F /dev/null "$@"; fi
"$CODEMUX_FIXTURE_REAL_SSH" -G -F /dev/null "$@" >/dev/null || exit 2
printf 'verified %s\n' "$*" >&2
exit 1
"#,
            ),
        ] {
            let executable = root.path().join(file);
            fs::write(&executable, script).unwrap();
            fs::set_permissions(executable, fs::Permissions::from_mode(0o700)).unwrap();
        }
        let path = std::env::join_paths(
            std::iter::once(root.path().to_owned())
                .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        let mut config = crate::git::git_command();
        config.current_dir(root.path()).args([
            "config",
            "--global",
            "core.sshCommand",
            "sh -c 'echo unexpected-override >&2; exit 1'",
        ]);
        let configured = config.output().unwrap();
        assert!(configured.status.success(), "{configured:?}");

        let verify = |output: std::process::Output| {
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(!output.status.success(), "{output:?}");
            assert!(stderr.contains("verified "), "{stderr}");
            assert!(stderr.contains("StrictHostKeyChecking=yes"), "{stderr}");
            assert!(!stderr.contains("unexpected-override"), "{stderr}");
        };
        let remote = "ssh://git@fixture.invalid/repo";
        let mut clone = crate::git::git_command();
        clone.current_dir(root.path())
            .env("PATH", &path)
            .env("CODEMUX_FIXTURE_REAL_GIT", &real_git)
            .env("CODEMUX_FIXTURE_REAL_SSH", &real_ssh)
            .args(["clone", "--", remote, "verified-clone"]);
        let _policy = unattended_git(&mut clone, Some(Path::new("verified-clone"))).unwrap();
        verify(clone.output().unwrap());

        let script = unattended_git_script(&format!("git ls-remote --heads '{remote}'"));
        verify(Command::new("sh")
            .current_dir(root.path())
            .env("PATH", &path)
            .env("CODEMUX_FIXTURE_REAL_GIT", &real_git)
            .env("CODEMUX_FIXTURE_REAL_SSH", &real_ssh)
            .args(["-c", &script])
            .output()
            .unwrap());
    }

    #[test]
    fn git_default_is_strict_and_clone_keeps_checkout_ssh_override() {
        if crate::test_isolation::isolated(
            "ssh_policy::unattended_git_tests::git_default_is_strict_and_clone_keeps_checkout_ssh_override",
        ) {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let path = std::env::join_paths(
            std::iter::once(root.path().to_owned())
                .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        let fake_ssh = |path: &Path, label: &str| {
            fs::write(
                path,
                format!("#!/bin/sh\n[ \"$1\" != -G ] || exit 0\nprintf '%s\\n' \"{label} $*\" >&2\nexit 1\n"),
            )
            .unwrap();
            fs::set_permissions(path, fs::Permissions::from_mode(0o700)).unwrap();
        };
        fake_ssh(&root.path().join("ssh"), "default");
        let scoped_ssh = root.path().join("scoped-ssh");
        fake_ssh(&scoped_ssh, "scoped");

        let remote = "git@fixture.invalid:repo";
        let mut git = crate::git::git_command();
        git.current_dir(root.path())
            .env("PATH", &path)
            .args(["ls-remote", "--", remote]);
        let config = unattended_git(&mut git, None).unwrap().unwrap();
        assert_eq!(
            fs::metadata(config.path().join("config"))
                .unwrap()
                .permissions()
                .mode()
                & 0o111,
            0
        );
        let output = git.output().unwrap();
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("default "), "{stderr}");
        assert!(stderr.contains("StrictHostKeyChecking=yes"), "{stderr}");
        assert!(stderr.contains("ProxyCommand=none"), "{stderr}");

        let script = unattended_git_script(&format!("git ls-remote -- '{remote}'"));
        let output = Command::new("sh")
            .current_dir(root.path())
            .env("PATH", &path)
            .env("TMPDIR", root.path())
            .args(["-c", &script])
            .output()
            .unwrap();
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("default "), "{stderr}");
        assert!(stderr.contains("StrictHostKeyChecking=yes"), "{stderr}");
        assert!(stderr.contains("ProxyCommand=none"), "{stderr}");

        let scoped_config = root.path().join("scoped-config");
        let configure = |options: &[&str], key: &str, value: &str| {
            assert!(crate::git::git_command()
                .current_dir(root.path())
                .args(["config"])
                .args(options)
                .args([key, value])
                .status()
                .unwrap()
                .success());
        };
        configure(
            &["--file", scoped_config.to_str().unwrap()],
            "core.sshCommand",
            &crate::ssh::exec::sh_quote(scoped_ssh.to_str().unwrap()),
        );

        let mut git = crate::git::git_command();
        let checkout_context = root.path().join("checkout-context");
        fs::create_dir(&checkout_context).unwrap();
        fs::copy(&scoped_config, checkout_context.join("system-config")).unwrap();
        git.current_dir(root.path())
            .env("PATH", &path)
            .env("GIT_CONFIG_NOSYSTEM", "0")
            .env("GIT_CONFIG_SYSTEM", "system-config")
            .arg("-C")
            .arg(&checkout_context)
            .args(["ls-remote", "--", remote]);
        let _config = unattended_git(&mut git, None).unwrap().unwrap();
        let output = git.output().unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("scoped "), "{stderr}");
        assert!(!stderr.contains("default "), "{stderr}");

        let output = Command::new("sh")
            .current_dir(root.path())
            .env("PATH", &path)
            .env("GIT_CONFIG_GLOBAL", &scoped_config)
            .args(["-c", &script])
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("scoped "), "{stderr}");
        assert!(!stderr.contains("default "), "{stderr}");

        configure(
            &["--global"],
            "includeIf.gitdir:**/scoped-clone/.git.path",
            scoped_config.to_str().unwrap(),
        );
        let mut git = crate::git::git_command();
        git.current_dir(root.path()).env("PATH", &path).args([
            "-c",
            "ssh.variant=ssh",
            "clone",
            "--",
            remote,
            "scoped-clone",
        ]);
        let _config = unattended_git(&mut git, Some(Path::new("scoped-clone"))).unwrap();
        let output = git.output().unwrap();
        assert!(!output.status.success());
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("scoped "), "{stderr}");
        assert!(!stderr.contains("default "), "{stderr}");
    }

    #[test]
    fn legacy_git_keeps_local_clone_and_pins_the_default_or_scoped_ssh_command() {
        if crate::test_isolation::isolated(
            "ssh_policy::unattended_git_tests::legacy_git_keeps_local_clone_and_pins_the_default_or_scoped_ssh_command",
        ) {
            return;
        }
        let root = tempfile::tempdir().unwrap();
        let git_location = Command::new("sh")
            .args(["-c", "command -v git"])
            .output()
            .unwrap();
        assert!(git_location.status.success(), "{git_location:?}");
        let real_git = String::from_utf8(git_location.stdout).unwrap();
        let real_git = real_git.trim_end();
        let fixture = |name: &str, script: &str| {
            let path = root.path().join(name);
            fs::write(&path, script).unwrap();
            fs::set_permissions(&path, fs::Permissions::from_mode(0o700)).unwrap();
            path
        };
        fixture(
            "git",
            "#!/bin/sh\nunset GIT_CONFIG_SYSTEM\nexec \"$CODEMUX_FIXTURE_REAL_GIT\" \"$@\"\n",
        );
        fixture(
            "ssh",
            "#!/bin/sh\n[ \"$1\" != -G ] || exit 0\nprintf 'verified %s\\n' \"$*\" >&2\nexit 1\n",
        );
        let scoped_ssh = fixture(
            "scoped-ssh",
            "#!/bin/sh\n[ \"$1\" != -G ] || exit 0\nprintf 'explicit %s\\n' \"$*\" >&2\nexit 1\n",
        );
        let plink = fixture(
            "plink",
            "#!/bin/sh\n[ \"$1\" != -G ] || exit 1\nprintf 'plink %s\\n' \"$*\" >&2\nexit 1\n",
        );
        let path = std::env::join_paths(
            std::iter::once(root.path().to_owned())
                .chain(std::env::split_paths(&std::env::var_os("PATH").unwrap())),
        )
        .unwrap();
        let command = || {
            let mut git = crate::git::git_command();
            git.current_dir(root.path())
                .env("PATH", &path)
                .env("CODEMUX_FIXTURE_REAL_GIT", real_git);
            git
        };
        let run = |mut git: Command, clone_destination| {
            let _config = unattended_git(&mut git, clone_destination).unwrap();
            git.output().unwrap()
        };
        let init = command().args(["init", "--bare", "origin"]).output().unwrap();
        assert!(init.status.success(), "{init:?}");
        let mut clone = command();
        clone.args(["clone", "--", "./origin", "local-clone"]);
        let output = run(clone, Some(Path::new("local-clone")));
        assert!(output.status.success(), "{output:?}");

        let remote = "git@fixture.invalid:repo";
        let mut default = command();
        default.args(["ls-remote", "--", remote]);
        let output = run(default, None);
        assert!(!output.status.success(), "{output:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("verified "), "{stderr}");
        assert!(stderr.contains("StrictHostKeyChecking=yes"), "{stderr}");

        let config = root.path().join("scoped-config");
        let output = command()
            .args(["config", "--file"])
            .arg(&config)
            .arg("core.sshCommand")
            .arg(shell_quote(scoped_ssh.to_str().unwrap()))
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        let output = command()
            .args([
                "config",
                "--global",
                "includeIf.gitdir:**/ssh-clone/.git.path",
            ])
            .arg(&config)
            .output()
            .unwrap();
        assert!(output.status.success(), "{output:?}");
        let mut scoped = command();
        scoped.args(["clone", "--", remote, "ssh-clone"]);
        let output = run(scoped, Some(Path::new("ssh-clone")));
        assert!(!output.status.success(), "{output:?}");
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(stderr.contains("explicit "), "{stderr}");
        assert!(!stderr.contains("verified "), "{stderr}");

        let configure = |args: &[&str]| {
            let output = command().arg("config").args(args).output().unwrap();
            assert!(output.status.success(), "{output:?}");
        };
        let plink_command = shell_quote(plink.to_str().unwrap());
        configure(&["--global", "core.sshCommand", &plink_command]);
        let port_url = "ssh://git@fixture.invalid:2205/repo";
        let assert_plink_port = |output: std::process::Output| {
            let stderr = String::from_utf8_lossy(&output.stderr);
            assert!(!output.status.success(), "{output:?}");
            assert!(stderr.contains("plink -P 2205 git@fixture.invalid"), "{stderr}");
            assert!(!stderr.contains("verified "), "{stderr}");
        };
        let mut known = command();
        known.args(["ls-remote", "--", port_url]);
        assert_plink_port(run(known, None));
        let mut known_clone = command();
        known_clone.args(["clone", "--", port_url, "plink-clone"]);
        assert_plink_port(run(known_clone, Some(Path::new("plink-clone"))));

        let mut removed = command();
        removed.args(["ls-remote", "--", remote]);
        let _config = unattended_git(&mut removed, None).unwrap().unwrap();
        configure(&["--global", "--unset", "core.sshCommand"]);
        let output = removed.output().unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(!output.status.success(), "{output:?}");
        assert!(stderr.contains("ssh-requires-git-2.3"), "{stderr}");
        assert!(!stderr.contains("verified "), "{stderr}");

        let config_path = config.to_str().unwrap();
        configure(&["--file", config_path, "core.sshCommand", &plink_command]);
        configure(&["--file", config_path, "ssh.variant", "plink"]);
        let mut scoped_plink = command();
        scoped_plink.args(["clone", "--", port_url, "ssh-clone"]);
        assert_plink_port(run(scoped_plink, Some(Path::new("ssh-clone"))));
    }
}
