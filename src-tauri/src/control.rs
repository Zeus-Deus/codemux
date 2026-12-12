use crate::control_identity::{ControlClient, SocketCaller};
use crate::indexing;
use crate::memory;
use crate::state::AppStateStore;
use crate::terminal::PtyState;
use serde::{Deserialize, Serialize};
use serde_json::Value;
#[cfg(unix)]
use std::fs;
use std::path::PathBuf;
use tauri::{AppHandle, Manager, Runtime, State};
use tokio::io::{AsyncBufReadExt, AsyncRead, AsyncWrite, AsyncWriteExt, BufReader};

// ---------------------------------------------------------------------------
// Transport abstraction
//
// The control channel is a line-oriented JSON protocol that needs one of two
// underlying transports:
//   * Unix domain sockets at `$XDG_RUNTIME_DIR/codemux.sock` (or a /tmp
//     fallback) on Linux/macOS.
//   * Windows named pipes at `\\.\pipe\codemux-{username}` on Windows.
//
// Both transports expose the same tiny API (bind, accept, connect, sync
// liveness probe). The rest of `control.rs` is generic over the concrete
// stream type using `tokio::io::AsyncRead + AsyncWrite + Unpin`, so command
// handlers and the dispatch loop never have to know which platform they are
// running on.
// ---------------------------------------------------------------------------

#[cfg(unix)]
mod unix_transport {
    use std::fs;
    use std::io::{self, ErrorKind};
    use std::os::fd::AsRawFd;
    use std::os::unix::fs::{FileTypeExt, MetadataExt};
    use std::os::unix::net::UnixStream as BlockingUnixStream;
    use std::path::{Path, PathBuf};
    use tokio::net::{UnixListener, UnixStream};

    use super::SOCKET_BASENAME;
    use crate::control_identity::local_peer_credentials;

    pub type ServerStream = UnixStream;
    pub type ClientStream = UnixStream;

    pub struct Listener(UnixListener);

    pub fn bind(path: &Path) -> io::Result<Listener> {
        let uid = effective_uid();
        let parent = path.parent().ok_or_else(untrusted_runtime)?;
        let (parent, private) = trusted_runtime(parent, uid)?;
        let filename = path.file_name().ok_or_else(untrusted_runtime)?;
        let path = parent.join(filename);
        // Serialize bind and crash recovery across Codemux instances without
        // creating another filesystem entry in the runtime directory.
        let directory = fs::File::open(&parent)?;
        directory.try_lock()?;
        match UnixListener::bind(&path) {
            Err(error) if error.kind() == ErrorKind::AddrInUse && private => {
                remove_stale_socket(&path, uid)?;
                UnixListener::bind(&path).map(Listener)
            }
            result => result.map(Listener),
        }
    }

    fn untrusted_runtime() -> io::Error {
        io::Error::new(ErrorKind::PermissionDenied, "untrusted control runtime directory")
    }

    /// Resolve system path aliases such as macOS /tmp, then use the resolved
    /// path for every operation. A directory is replaceable if an unrelated
    /// account can write its parent without the sticky-bit restriction.
    fn trusted_runtime(dir: &Path, uid: u32) -> io::Result<(PathBuf, bool)> {
        if !dir.is_absolute() {
            return Err(untrusted_runtime());
        }
        let private = check_runtime_ancestors(dir, uid)?;
        let resolved = dir.canonicalize()?;
        let private = if resolved == dir {
            private
        } else {
            check_runtime_ancestors(&resolved, uid)?
        };
        Ok((resolved, private))
    }

    fn check_runtime_ancestors(dir: &Path, uid: u32) -> io::Result<bool> {
        let mut private = false;
        let ancestors: Vec<_> = dir.ancestors().collect();
        for ancestor in ancestors.into_iter().rev() {
            let meta = fs::symlink_metadata(ancestor)?;
            if meta.uid() != 0 && meta.uid() != uid {
                return Err(untrusted_runtime());
            }
            // The system's /tmp can be an alias, but the runtime dir itself
            // must be a real directory. Its canonical ancestors are checked too.
            if meta.is_symlink() && ancestor != dir {
                continue;
            }
            let mode = meta.mode();
            if !meta.is_dir()
                || (mode & 0o022 != 0 && mode & 0o1000 == 0)
                || (ancestor == dir && (meta.uid() != uid || mode & 0o022 != 0))
            {
                return Err(untrusted_runtime());
            }
            private |= meta.uid() == uid && mode & 0o077 == 0;
        }
        Ok(private)
    }

    fn remove_stale_socket(path: &Path, uid: u32) -> io::Result<()> {
        let occupied = || io::Error::new(ErrorKind::AddrInUse, "control socket path is occupied");
        if path.file_name().and_then(|name| name.to_str()) != Some(&format!("{SOCKET_BASENAME}.sock")) {
            return Err(occupied());
        }
        let original = fs::symlink_metadata(path)?;
        if !original.file_type().is_socket() || original.uid() != uid {
            return Err(occupied());
        }
        match BlockingUnixStream::connect(path) {
            Err(error) if error.kind() == ErrorKind::ConnectionRefused => {}
            Err(error) => return Err(error),
            Ok(_) => return Err(occupied()),
        }
        let current = fs::symlink_metadata(path)?;
        if (current.dev(), current.ino()) != (original.dev(), original.ino())
            || !current.file_type().is_socket()
            || current.uid() != uid
        {
            return Err(occupied());
        }
        fs::remove_file(path)?;
        crate::diagnostics::stderr_line(&format!(
            "[codemux::control] Removed stale control socket at {path:?}"
        ));
        Ok(())
    }

    fn effective_uid() -> u32 {
        // SAFETY: geteuid takes no arguments and returns the effective UID.
        unsafe { libc::geteuid() }
    }

    #[cfg(any(target_os = "linux", target_os = "android"))]
    fn blocking_peer_uid(stream: &BlockingUnixStream) -> io::Result<u32> {
        let mut creds = std::mem::MaybeUninit::<libc::ucred>::uninit();
        let mut size = std::mem::size_of::<libc::ucred>() as libc::socklen_t;
        // SAFETY: stream keeps the descriptor open, and creds names a writable
        // buffer of the given size. Read it only after a successful full write.
        let result = unsafe {
            libc::getsockopt(
                stream.as_raw_fd(),
                libc::SOL_SOCKET,
                libc::SO_PEERCRED,
                creds.as_mut_ptr().cast(),
                &mut size,
            )
        };
        if result != 0 {
            return Err(io::Error::last_os_error());
        }
        if size as usize != std::mem::size_of::<libc::ucred>() {
            return Err(io::Error::new(ErrorKind::InvalidData, "truncated Unix peer credentials"));
        }
        Ok(unsafe { creds.assume_init() }.uid)
    }

    #[cfg(not(any(target_os = "linux", target_os = "android")))]
    fn blocking_peer_uid(stream: &BlockingUnixStream) -> io::Result<u32> {
        let mut uid = 0;
        let mut gid = 0;
        // SAFETY: stream keeps the descriptor open, and both out-pointers
        // name writable values of the types expected by getpeereid.
        if unsafe { libc::getpeereid(stream.as_raw_fd(), &mut uid, &mut gid) } != 0 {
            return Err(io::Error::last_os_error());
        }
        Ok(uid)
    }

    impl Listener {
        /// The stream and the peer's pid (`SO_PEERCRED`), when the kernel
        /// reports one. A peer in another pid namespace reads as 0.
        pub async fn accept(&self) -> std::io::Result<(ServerStream, Option<u32>)> {
            loop {
                let (stream, _) = self.0.accept().await?;
                let Ok(peer) = local_peer_credentials(&stream) else {
                    continue;
                };
                let peer_pid = peer.pid().and_then(|pid| u32::try_from(pid).ok());
                return Ok((stream, peer_pid));
            }
        }
    }

    pub async fn connect(path: &Path) -> std::io::Result<ClientStream> {
        let stream = UnixStream::connect(path).await?;
        local_peer_credentials(&stream)?;
        Ok(stream)
    }

    /// Blocking probe: does a server respond on this path right now?
    /// Safe to call from sync contexts (e.g. startup path before the tokio
    /// runtime exists) because it uses the std networking API.
    pub fn sync_liveness_probe(path: &Path) -> bool {
        sync_liveness_probe_for_uid(path, effective_uid())
    }

    pub(super) fn sync_liveness_probe_for_uid(path: &Path, uid: u32) -> bool {
        BlockingUnixStream::connect(path)
            .and_then(|stream| blocking_peer_uid(&stream))
            .is_ok_and(|peer_uid| peer_uid == uid)
    }
}

#[cfg(windows)]
mod windows_transport {
    use std::io;
    use std::os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle};
    use std::path::Path;
    use tokio::net::windows::named_pipe::{
        ClientOptions, NamedPipeClient, NamedPipeServer, ServerOptions,
    };
    use tokio::sync::Mutex;
    use windows_sys::Win32::{
        Foundation::HANDLE,
        Security::{EqualSid, GetTokenInformation, TokenUser, TOKEN_QUERY, TOKEN_USER},
        System::{
            Pipes::{GetNamedPipeClientProcessId, GetNamedPipeServerProcessId},
            Threading::{
                GetCurrentProcess, OpenProcess, OpenProcessToken,
                PROCESS_QUERY_LIMITED_INFORMATION,
            },
        },
    };

    pub type ServerStream = NamedPipeServer;
    pub type ClientStream = NamedPipeClient;

    fn invalid_peer(message: &'static str) -> io::Error {
        io::Error::new(io::ErrorKind::PermissionDenied, message)
    }

    fn process_token(process: HANDLE) -> io::Result<OwnedHandle> {
        let mut token = std::ptr::null_mut();
        if unsafe { OpenProcessToken(process, TOKEN_QUERY, &mut token) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if token.is_null() {
            return Err(invalid_peer("control pipe process has no token"));
        }
        // SAFETY: OpenProcessToken returned an owned, non-null handle.
        Ok(unsafe { OwnedHandle::from_raw_handle(token) })
    }

    fn token_user(token: &OwnedHandle) -> io::Result<Vec<usize>> {
        let mut required = 0u32;
        unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                std::ptr::null_mut(),
                0,
                &mut required,
            );
        }
        if required < std::mem::size_of::<TOKEN_USER>() as u32 || required > 65_536 {
            return Err(io::Error::new(io::ErrorKind::InvalidData, "invalid token user size"));
        }
        // Vec<usize> provides the alignment required by TOKEN_USER. Windows
        // writes the SID into this same buffer and sets User.Sid to point at it.
        let words = (required as usize).div_ceil(std::mem::size_of::<usize>());
        let mut buffer = vec![0usize; words];
        if unsafe {
            GetTokenInformation(
                token.as_raw_handle(),
                TokenUser,
                buffer.as_mut_ptr().cast(),
                (words * std::mem::size_of::<usize>()) as u32,
                &mut required,
            )
        } == 0
        {
            return Err(io::Error::last_os_error());
        }
        Ok(buffer)
    }

    fn same_user_process(pid: u32) -> io::Result<()> {
        if pid == 0 {
            return Err(invalid_peer("control pipe peer has no process id"));
        }
        let process = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, 0, pid) };
        if process.is_null() {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: OpenProcess returned an owned, non-null handle.
        let process = unsafe { OwnedHandle::from_raw_handle(process) };
        let peer_token = process_token(process.as_raw_handle())?;
        let owner_token = process_token(unsafe { GetCurrentProcess() })?;
        let peer_user = token_user(&peer_token)?;
        let owner_user = token_user(&owner_token)?;
        // SAFETY: both aligned buffers contain TOKEN_USER values returned by
        // GetTokenInformation, and remain alive through the SID comparison.
        let peer_sid = unsafe { (*(peer_user.as_ptr().cast::<TOKEN_USER>())).User.Sid };
        let owner_sid = unsafe { (*(owner_user.as_ptr().cast::<TOKEN_USER>())).User.Sid };
        if peer_sid.is_null() || owner_sid.is_null() || unsafe { EqualSid(peer_sid, owner_sid) } == 0 {
            return Err(invalid_peer("control pipe peer is not this OS user"));
        }
        Ok(())
    }

    fn client_pid(server: &NamedPipeServer) -> io::Result<u32> {
        let mut pid = 0;
        if unsafe { GetNamedPipeClientProcessId(server.as_raw_handle(), &mut pid) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if pid == 0 {
            return Err(invalid_peer("control pipe client has no process id"));
        }
        Ok(pid)
    }

    fn authenticate_server(handle: HANDLE) -> io::Result<()> {
        let mut pid = 0;
        if unsafe { GetNamedPipeServerProcessId(handle, &mut pid) } == 0 {
            return Err(io::Error::last_os_error());
        }
        if pid == 0 {
            return Err(invalid_peer("control pipe server has no process id"));
        }
        same_user_process(pid)
    }

    /// Wraps the "current waiting server instance" for a named pipe. Windows
    /// named pipes consume a server instance on every client connect, so we
    /// must eagerly create the next instance inside `accept()` before
    /// returning the connected one to the caller.
    pub struct Listener {
        pipe_name: String,
        pending: Mutex<Option<NamedPipeServer>>,
    }

    pub fn bind(path: &Path) -> std::io::Result<Listener> {
        let pipe_name = path.to_string_lossy().into_owned();
        // `first_pipe_instance(true)` ensures no other process has already
        // created a pipe with this name — this is the Windows equivalent of
        // the sync liveness probe done by the caller on Unix.
        let first = ServerOptions::new()
            .first_pipe_instance(true)
            .create(&pipe_name)?;
        Ok(Listener {
            pipe_name,
            pending: Mutex::new(Some(first)),
        })
    }

    impl Listener {
        /// The stream and the connecting process's kernel-reported pid. A
        /// foreign account cannot acquire the owner's control authority even
        /// if the process default pipe ACL is wider than expected.
        pub async fn accept(&self) -> std::io::Result<(ServerStream, Option<u32>)> {
            let mut guard = self.pending.lock().await;
            loop {
                let pending = guard.as_ref().ok_or_else(|| {
                    io::Error::new(io::ErrorKind::Other, "named pipe listener has no pending server instance")
                })?;
                let connected = pending.connect().await;
                let server = guard.take().expect("pending server exists");
                // Re-arm before examining the connected process. Rejected
                // clients and aborted connects must not disable the listener.
                *guard = Some(ServerOptions::new().create(&self.pipe_name)?);
                if connected.is_err() {
                    continue;
                }
                match client_pid(&server).and_then(|pid| same_user_process(pid).map(|()| pid)) {
                    Ok(pid) => return Ok((server, Some(pid))),
                    Err(error) => {
                        crate::diagnostics::stderr_line(&format!("[codemux::control] Refused named pipe client: {error}"));
                    }
                }
            }
        }
    }

    pub async fn connect(path: &Path) -> std::io::Result<ClientStream> {
        let pipe_name = path.to_string_lossy().into_owned();

        // Windows named pipes do NOT queue pending connections the way Unix
        // sockets do — there's a brief window between the server's `accept()`
        // returning a connected instance and the bind of the next instance,
        // during which a client `open()` call gets ERROR_PIPE_BUSY (raw OS
        // error 231). This surfaces in practice when a Claude Code subagent
        // fires multiple `codemux <subcommand>` invocations rapidly: each
        // spawns a fresh CLI client process, and the second/third arrive
        // before the server has re-armed.
        //
        // The documented Windows pattern (per MSDN's WaitNamedPipe page) is
        // to wait briefly and retry. We use exponential backoff capped at
        // 200ms with a total worst-case budget of ~385ms before giving up,
        // which is well under the human-perceptible threshold for a CLI
        // command and effectively eliminates the race in normal use.
        const ERROR_PIPE_BUSY: i32 = 231;
        let backoffs_ms: [u64; 5] = [10, 25, 50, 100, 200];

        let mut last_err: Option<std::io::Error> = None;
        for delay_ms in std::iter::once(0).chain(backoffs_ms.iter().copied()) {
            if delay_ms > 0 {
                tokio::time::sleep(std::time::Duration::from_millis(delay_ms)).await;
            }
            match ClientOptions::new().open(&pipe_name) {
                Ok(stream) => {
                    authenticate_server(stream.as_raw_handle())?;
                    return Ok(stream);
                }
                Err(err) if err.raw_os_error() == Some(ERROR_PIPE_BUSY) => {
                    last_err = Some(err);
                    continue;
                }
                Err(err) => return Err(err),
            }
        }
        Err(last_err.unwrap_or_else(|| {
            std::io::Error::new(
                std::io::ErrorKind::Other,
                "control pipe busy after retries",
            )
        }))
    }

    /// Blocking probe: an owned server must be listening, not merely any
    /// process that claimed the predictable name before the app started.
    pub fn sync_liveness_probe(path: &Path) -> bool {
        let pipe_name = path.to_string_lossy().into_owned();
        let Ok(stream) = std::fs::OpenOptions::new()
            .read(true)
            .write(true)
            .open(&pipe_name)
        else {
            return false;
        };
        match authenticate_server(stream.as_raw_handle()) {
            Ok(()) => true,
            Err(error) => {
                crate::diagnostics::stderr_line(&format!("[codemux::control] Ignoring untrusted named pipe server: {error}"));
                false
            }
        }
    }

    #[cfg(test)]
    mod tests {
        use super::same_user_process;

        #[test]
        fn process_user_must_be_attested() {
            same_user_process(std::process::id()).expect("current process has its own user SID");
            assert!(same_user_process(0).is_err());
            assert!(same_user_process(u32::MAX).is_err());
        }
    }
}

#[cfg(unix)]
use unix_transport as transport;
#[cfg(windows)]
use windows_transport as transport;

/// 2: requests may carry `client` (who is calling), and the server enforces
/// the access a client asks for. Do not reuse 2 for another change.
const CONTROL_PROTOCOL_VERSION: u32 = 2;

#[derive(Debug, Serialize, Deserialize)]
pub struct ControlRequest {
    pub command: String,
    #[serde(default)]
    pub params: Value,
}

/// One line on the control socket: the command plus who is asking.
///
/// With `client: None` the bytes are exactly a bare `ControlRequest`, and an
/// older server (no `deny_unknown_fields`) reads a newer line as one.
#[derive(Debug, Serialize, Deserialize)]
pub struct ControlEnvelope {
    #[serde(flatten)]
    pub request: ControlRequest,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub client: Option<ControlClient>,
    /// The owner passphrase for this one request, when the owner lock is on.
    /// The CLI sends it only after a hidden terminal prompt; nothing stores it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub owner_proof: Option<crate::owner_auth::OwnerProof>,
}

#[derive(Debug, Serialize, Deserialize)]
pub struct ControlResponse {
    pub ok: bool,
    pub protocol_version: u32,
    pub data: Option<Value>,
    pub error: Option<String>,
}

/// Basename for the control socket / named pipe. Debug builds use a
/// distinct name so a locally-running dev build doesn't collide with the
/// installed release build (and vice versa).
#[cfg(debug_assertions)]
const SOCKET_BASENAME: &str = "codemux-dev";
#[cfg(not(debug_assertions))]
const SOCKET_BASENAME: &str = "codemux";

#[cfg(unix)]
pub fn control_socket_path() -> Option<PathBuf> {
    let socket_file = format!("{SOCKET_BASENAME}.sock");
    let uid = unsafe { libc::geteuid() };
    if let Some(runtime_dir) = std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from) {
        if private_runtime_dir(&runtime_dir, uid) {
            return Some(runtime_dir.join(&socket_file));
        }
        crate::diagnostics::stderr_line(&format!(
            "[codemux::control] XDG_RUNTIME_DIR {} is not an owned private directory; using the fallback",
            runtime_dir.display()
        ));
    }

    // Create the fallback privately in one operation. An existing entry
    // must already be a private directory owned by this account.
    use std::os::unix::fs::{DirBuilderExt, MetadataExt};
    let fallback_dir = fallback_runtime_dir(uid);
    if let Err(error) = fs::DirBuilder::new().mode(0o700).create(&fallback_dir) {
        let private = error.kind() == std::io::ErrorKind::AlreadyExists
            && fs::symlink_metadata(&fallback_dir)
                .is_ok_and(|meta| meta.is_dir() && meta.uid() == uid && meta.mode() & 0o077 == 0);
        if !private {
            crate::diagnostics::stderr_line(&format!(
                "[codemux::control] Cannot use fallback runtime dir {}: {error}",
                fallback_dir.display()
            ));
            return None;
        }
    }
    crate::diagnostics::stderr_line(&format!(
        "[codemux::control] Using fallback runtime dir: {}",
        fallback_dir.display()
    ));
    Some(fallback_dir.join(&socket_file))
}

#[cfg(unix)]
fn private_runtime_dir(path: &std::path::Path, uid: u32) -> bool {
    use std::os::unix::fs::{MetadataExt, PermissionsExt};
    path.is_absolute() && fs::symlink_metadata(path).is_ok_and(|meta| {
        meta.is_dir() && meta.uid() == uid && meta.permissions().mode() & 0o777 == 0o700
    })
}

/// The runtime dir the server falls back to without `XDG_RUNTIME_DIR`.
#[cfg(unix)]
fn fallback_runtime_dir(uid: u32) -> PathBuf {
    // `#[cfg(unix)]` — the hardcoded /tmp path is reachable only on Unix and
    // matches the XDG fallback convention for systems that don't set
    // XDG_RUNTIME_DIR. The tmp-literal-ok marker tells the meta-test in
    // agent_context.rs that this is intentional and not a Windows regression.
    PathBuf::from(format!("/tmp/codemux-{uid}")) // tmp-literal-ok
}

/// Where a client looks for the app's socket, in the order it tries them
/// (see [`Connection::open`]). The server binds only [`control_socket_path`].
#[cfg(unix)]
pub(crate) fn control_socket_candidates() -> Vec<PathBuf> {
    let uid = unsafe { libc::geteuid() };
    socket_candidates(
        std::env::var_os("XDG_RUNTIME_DIR").map(PathBuf::from).filter(|dir| private_runtime_dir(dir, uid)),
        std::path::Path::new("/run/user"),
        uid,
        || client_fallback_socket(fallback_runtime_dir(uid), uid),
    )
}

/// The `/tmp` fallback socket as a client sees it. Creating the dir and
/// logging the fallback belong to the server ([`control_socket_path`]); a
/// client runs this on every request. Like the server, it never uses a dir
/// another uid owns. A dir that is not there yet still names the socket, so
/// the connection error says where the server would listen.
#[cfg(unix)]
fn client_fallback_socket(dir: PathBuf, uid: u32) -> Option<PathBuf> {
    use std::os::unix::fs::MetadataExt;
    match fs::symlink_metadata(&dir) {
        Ok(meta) if !meta.is_dir() || meta.uid() != uid || meta.mode() & 0o077 != 0 => None,
        Err(error) if error.kind() != std::io::ErrorKind::NotFound => None,
        _ => Some(dir.join(format!("{SOCKET_BASENAME}.sock"))),
    }
}

#[cfg(windows)]
pub(crate) fn control_socket_candidates() -> Vec<PathBuf> {
    control_socket_path().into_iter().collect()
}

/// MCP clients such as Codex and Hermes start servers with an env allow-list
/// that drops `XDG_RUNTIME_DIR`, while the app still listens in the systemd
/// runtime dir. So when the variable is unset, try `/run/user/<uid>` (only if
/// that uid owns it) before the server's own fallback. When it is set, use
/// only it: tests point it at a temp dir to stay away from a real app.
#[cfg(unix)]
fn socket_candidates(
    xdg_runtime_dir: Option<PathBuf>,
    run_user: &std::path::Path,
    uid: u32,
    fallback: impl FnOnce() -> Option<PathBuf>,
) -> Vec<PathBuf> {
    let socket_file = format!("{SOCKET_BASENAME}.sock");
    if let Some(runtime_dir) = xdg_runtime_dir {
        return vec![runtime_dir.join(socket_file)];
    }
    let runtime_dir = run_user.join(uid.to_string());
    let mut candidates = Vec::new();
    if private_runtime_dir(&runtime_dir, uid) {
        candidates.push(runtime_dir.join(&socket_file));
    }
    candidates.extend(fallback());
    candidates
}

/// Build the Windows named-pipe path for the given username.
///
/// Extracted from `control_socket_path()` so tests can drive it with
/// arbitrary usernames without touching the process-global `USERNAME`
/// env var (which would race with parallel test execution).
///
/// The pipe lives under the `\\.\pipe\` virtual namespace — no filesystem
/// ownership or permission bookkeeping is required because named pipes
/// inherit the creating user's security descriptor by default.
///
/// Sanitization rule: anything that isn't alphanumeric / underscore /
/// dash is replaced with `_`. This guarantees we never emit an invalid
/// pipe name even if the username contains spaces, separators, or any
/// of the Windows-forbidden filename characters (`\ / : * ? " < > |`).
/// Empty or whitespace-only inputs fall back to `default` so the result
/// always has a non-empty user segment.
///
/// Not cfg-gated — pure string manipulation, safe to compile and test
/// on every platform. Only `control_socket_path()` on Windows actually
/// calls it at runtime.
#[allow(dead_code)] // only called from the Windows branch of control_socket_path
fn build_pipe_path(username: &str) -> PathBuf {
    let base = if username.trim().is_empty() {
        "default".to_string()
    } else {
        username.to_string()
    };
    let sanitized: String = base
        .chars()
        .map(|c| if c.is_alphanumeric() || c == '_' || c == '-' { c } else { '_' })
        .collect();
    PathBuf::from(format!(r"\\.\pipe\{SOCKET_BASENAME}-{sanitized}"))
}

#[cfg(windows)]
pub fn control_socket_path() -> Option<PathBuf> {
    let username = std::env::var("USERNAME").unwrap_or_default();
    Some(build_pipe_path(&username))
}

/// Blocking check: is another Codemux control server currently listening?
/// Safe to call from sync contexts (e.g. before the Tauri runtime spins up).
///
/// For a server's own "is another instance running" check: it probes only the
/// path this process would bind. Clients use [`control_server_reachable`].
pub fn control_server_is_running() -> bool {
    match control_socket_path() {
        Some(path) => transport::sync_liveness_probe(&path),
        None => false,
    }
}

/// Blocking check: does a Codemux app or `codemux serve` answer where clients
/// look for one ([`control_socket_candidates`])? This is what
/// [`send_control_request`] would reach, including the `/run/user/<uid>`
/// socket when an MCP client stripped `XDG_RUNTIME_DIR`. A stale socket file
/// does not count.
pub fn control_server_reachable() -> bool {
    any_answers(&control_socket_candidates())
}

fn any_answers(candidates: &[PathBuf]) -> bool {
    candidates.iter().any(|path| transport::sync_liveness_probe(path))
}

/// Resolve "default" or empty browser_id to the first active browser session's actual ID.
fn resolve_browser_id<R: Runtime>(app: &AppHandle<R>, requested: &str) -> String {
    if !requested.is_empty() && requested != "default" {
        return requested.to_string();
    }
    let state: State<'_, AppStateStore> = app.state();
    let snapshot = state.snapshot();
    snapshot
        .browser_sessions
        .first()
        .map(|s| s.browser_id.0.clone())
        .unwrap_or_else(|| "default".to_string())
}

pub fn spawn_control_server<R: Runtime>(app: AppHandle<R>) {
    let Some(socket_path) = control_socket_path() else {
        crate::diagnostics::stderr_line(
            "[codemux::control] Control socket path unavailable, skipping control server",
        );
        #[cfg(debug_assertions)]
        {
            let pid = std::process::id();
            let startup_id = std::env::var("CODEMUX_STARTUP_ID").unwrap_or_else(|_| "<unset>".into());
            crate::diagnostics::native_startup_breadcrumb(&format!(
                "[{}] startup_id={} pid={} component=control outcome=skip_no_socket_path",
                chrono::Local::now().format("%s"),
                startup_id,
                pid
            ));
        }
        return;
    };

    #[cfg(debug_assertions)]
    {
        let pid = std::process::id();
        let startup_id = std::env::var("CODEMUX_STARTUP_ID").unwrap_or_else(|_| "<unset>".into());
        crate::diagnostics::native_startup_breadcrumb(&format!(
            "[{}] startup_id={} pid={} component=control event=spawn_control_server socket_path={}",
            chrono::Local::now().format("%s"),
            startup_id,
            pid,
            socket_path.display()
        ));
    }

    // If another Codemux instance is already responding on this transport,
    // do NOT steal it or start a second server.
    if transport::sync_liveness_probe(&socket_path) {
        crate::diagnostics::stderr_line(&format!(
            "[codemux::control] Existing control endpoint at {:?} is alive; skipping new control server",
            socket_path
        ));
        #[cfg(debug_assertions)]
        {
            let pid = std::process::id();
            let startup_id = std::env::var("CODEMUX_STARTUP_ID").unwrap_or_else(|_| "<unset>".into());
            crate::diagnostics::native_startup_breadcrumb(&format!(
                "[{}] startup_id={} pid={} component=control outcome=skip_existing_alive socket_path={}",
                chrono::Local::now().format("%s"),
                startup_id,
                pid,
                socket_path.display()
            ));
        }
        return;
    }

    // The owner lock this server enforces until it next starts.
    crate::owner_auth::load_for_server();

    tauri::async_runtime::spawn(async move {
        let listener = match transport::bind(&socket_path) {
            Ok(listener) => listener,
            Err(error) => {
                crate::diagnostics::stderr_line(&format!(
                    "[codemux::control] Failed to bind control endpoint: {error}"
                ));
                #[cfg(debug_assertions)]
                {
                    let pid = std::process::id();
                    let startup_id = std::env::var("CODEMUX_STARTUP_ID").unwrap_or_else(|_| "<unset>".into());
                    crate::diagnostics::native_startup_breadcrumb(&format!(
                        "[{}] startup_id={} pid={} component=control outcome=bind_failed socket_path={} error={}",
                        chrono::Local::now().format("%s"),
                        startup_id,
                        pid,
                        socket_path.display(),
                        error
                    ));
                }
                return;
            }
        };

        #[cfg(debug_assertions)]
        {
            let pid = std::process::id();
            let startup_id = std::env::var("CODEMUX_STARTUP_ID").unwrap_or_else(|_| "<unset>".into());
            crate::diagnostics::native_startup_breadcrumb(&format!(
                "[{}] startup_id={} pid={} component=control outcome=bind_ok socket_path={}",
                chrono::Local::now().format("%s"),
                startup_id,
                pid,
                socket_path.display()
            ));
        }

        loop {
            match listener.accept().await {
                Ok((stream, peer_pid)) => {
                    let app = app.clone();
                    tauri::async_runtime::spawn(async move {
                        if let Err(error) = handle_client(app, stream, peer_pid).await {
                            crate::diagnostics::stderr_line(&format!(
                                "[codemux::control] Client error: {error}"
                            ));
                        }
                    });
                }
                Err(error) => {
                    crate::diagnostics::stderr_line(&format!(
                        "[codemux::control] Accept error: {error}"
                    ));
                    break;
                }
            }
        }
    });
}

/// Lines a client may send ahead while a request parks. One more ends the
/// parked request with `resource_limit` and closes the connection.
const MAX_PIPELINED_LINES: usize = 64;

/// Answers each request line with one response line, in order.
///
/// A client must keep the connection open until it has read its reply. A
/// request that parks (`thread_wait`) ends when the client hangs up, since
/// nobody is left to read its result; lines the client pipelines meanwhile
/// are kept and answered after it, and the hang-up is still watched for.
/// The server keeps reading so it can see the hang-up, so a line past
/// [`MAX_PIPELINED_LINES`] is refused rather than left unread. Other
/// requests always run to the end.
async fn handle_client<R: Runtime, S>(app: AppHandle<R>, stream: S, peer_pid: Option<u32>) -> Result<(), String>
where
    S: AsyncRead + AsyncWrite + Unpin + Send,
{
    let (reader, mut writer) = tokio::io::split(stream);
    let mut lines = BufReader::new(reader).lines();
    let mut pipelined: std::collections::VecDeque<String> = std::collections::VecDeque::new();

    loop {
        let line = match pipelined.pop_front() {
            Some(line) => line,
            None => match lines
                .next_line()
                .await
                .map_err(|error| format!("Failed to read control request: {error}"))?
            {
                Some(line) => line,
                None => break,
            },
        };
        if line.trim().is_empty() {
            continue;
        }

        let mut overflowed = false;
        let response = match serde_json::from_str::<ControlEnvelope>(&line) {
            // A line this server cannot read (for example an access level a
            // newer client knows) is answered, so the client can say why.
            Err(error) => control_response(Err(crate::agent_control::ControlError::new(
                crate::agent_control::ErrorCode::InvalidArguments,
                format!("Invalid control request JSON: {error}"),
            )
            .to_string())),
            Ok(envelope) => {
                // Peer verification reads the OS process table and an owner
                // proof runs argon2, both blocking; keep them off the async
                // workers. A failed task closes the connection.
                let (client, proof) = (envelope.client, envelope.owner_proof);
                let resolved = tokio::task::spawn_blocking(move || {
                    crate::control_identity::resolve_socket_request(client, peer_pid, proof)
                })
                .await
                .map_err(|error| format!("Failed to verify control peer: {error}"))?;
                let request = envelope.request;
                let refused = match &resolved {
                    Err(refused) => Some(refused.clone()),
                    Ok((caller, _)) => locked_nested_write(caller, &request),
                };
                if let Some(refused) = refused {
                    control_response(Err(refused.to_string()))
                } else if !may_park(&request) {
                    let (caller, grant) = resolved.expect("refusals were answered above");
                    dispatch_socket_request(&app, &caller, grant, request).await
                } else {
                    let (caller, grant) = resolved.expect("refusals were answered above");
                    let work = dispatch_socket_request(&app, &caller, grant, request);
                    tokio::pin!(work);
                    loop {
                        tokio::select! {
                            response = &mut work => break response,
                            // `next_line` is cancel safe: no line is lost here.
                            next = lines.next_line() => match next {
                                Ok(Some(line)) if pipelined.len() < MAX_PIPELINED_LINES => pipelined.push_back(line),
                                // Holding it would grow without bound, and
                                // leaving it unread would stop the hang-up watch.
                                Ok(Some(_)) => {
                                    overflowed = true;
                                    break control_response(Err(crate::agent_control::ControlError::new(
                                        crate::agent_control::ErrorCode::ResourceLimit,
                                        format!("More than {MAX_PIPELINED_LINES} lines arrived while this request waited; send further requests after its reply"),
                                    )
                                    .to_string()));
                                }
                                Ok(None) | Err(_) => return Ok(()),
                            },
                        }
                    }
                }
            }
        };
        let payload = serde_json::to_string(&response)
            .map_err(|error| format!("Failed to encode control response: {error}"))?;
        writer
            .write_all(format!("{payload}\n").as_bytes())
            .await
            .map_err(|error| format!("Failed to write control response: {error}"))?;
        // The held lines go unanswered; the client learned why above.
        if overflowed {
            return Ok(());
        }
    }

    Ok(())
}

/// Whether `request` runs a registry tool that may park for a time the client
/// chooses: the same predicate the stdio and HTTP doors use.
fn may_park(request: &ControlRequest) -> bool {
    let tool = match request.command.as_str() {
        "tool_call" => request.params.get("name").and_then(Value::as_str),
        alias if crate::agent_control::registry::is_socket_alias(alias) => Some(alias),
        _ => None,
    };
    tool.and_then(crate::agent_control::registry::lookup).is_some_and(|(_, spec)| spec.may_wait())
}

/// Send a request to the running Codemux control endpoint and return the response.
/// Used by both the CLI and the MCP server to communicate with the Codemux app.
/// Transparently uses a Unix socket on Linux/macOS and a named pipe on Windows.
///
/// The request carries this process's identity (`ControlClient::current`).
pub async fn send_control_request(request: ControlRequest) -> Result<ControlResponse, String> {
    send_control_request_as(request, ControlClient::current().as_ref()).await
}

/// [`send_control_request`] with an explicit identity. `client = None` speaks
/// as the owner: tests that drive a real socket pass `None` so a developer's
/// own agent identity never leaks into them.
pub async fn send_control_request_as(
    request: ControlRequest,
    client: Option<&ControlClient>,
) -> Result<ControlResponse, String> {
    send_control_request_to(&control_socket_candidates(), request, client).await
}

/// The passphrase this `codemux` process was given, so a command that sends
/// several owner requests (such as `connect`) asks only once. It lives in this
/// process's memory only and is gone when the command exits; nothing writes
/// it anywhere, so the next command asks again.
static COMMAND_PROOF: std::sync::Mutex<Option<crate::owner_auth::OwnerProof>> = std::sync::Mutex::new(None);

/// With the owner lock on, a request that needs more than read access is
/// refused with `owner_proof_required`. At an interactive terminal the CLI
/// then asks for the passphrase and resends that request. Elsewhere (a
/// script, a pipe, `codemux mcp`) the refusal stands.
async fn send_control_request_to(
    candidates: &[PathBuf],
    request: ControlRequest,
    client: Option<&ControlClient>,
) -> Result<ControlResponse, String> {
    let mut connection = Connection::open(candidates).await?;
    if client.is_some_and(ControlClient::narrows) {
        ensure_server_enforces_access(&mut connection).await?;
    }
    let envelope = ControlEnvelope { request, client: client.cloned(), owner_proof: None };
    let response = connection.exchange(&envelope).await?;
    if !needs_owner_proof(&response) {
        return Ok(response);
    }
    let remembered = COMMAND_PROOF.lock().unwrap_or_else(std::sync::PoisonError::into_inner).clone();
    let proof = match remembered {
        Some(proof) => proof,
        None if crate::owner_auth::can_prompt() => {
            crate::owner_auth::OwnerProof::new(crate::owner_auth::prompt("Owner passphrase: ")?)
        }
        None => return Ok(response),
    };
    let response = connection.exchange(&ControlEnvelope { owner_proof: Some(proof.clone()), ..envelope }).await?;
    let mut remembered = COMMAND_PROOF.lock().unwrap_or_else(std::sync::PoisonError::into_inner);
    *remembered = (!refused_with_code(&response, crate::agent_control::ErrorCode::OwnerProofRejected)).then_some(proof);
    Ok(response)
}

fn refused_with_code(response: &ControlResponse, code: crate::agent_control::ErrorCode) -> bool {
    !response.ok && response.error.as_deref().is_some_and(|error| error.starts_with(&format!("{code}: ")))
}

fn needs_owner_proof(response: &ControlResponse) -> bool {
    refused_with_code(response, crate::agent_control::ErrorCode::OwnerProofRequired)
}

/// Send one request with an owner proof the caller already asked for (the
/// `codemux owner passphrase` commands, which need the current passphrase).
pub(crate) async fn send_control_request_with_proof(
    request: ControlRequest,
    proof: crate::owner_auth::OwnerProof,
) -> Result<ControlResponse, String> {
    let mut connection = Connection::open(&control_socket_candidates()).await?;
    let envelope = ControlEnvelope { request, client: ControlClient::current(), owner_proof: Some(proof) };
    connection.exchange(&envelope).await
}

/// MCP callers need a finite exchange even when the endpoint accepts but
/// stops responding. CLI callers retain their existing wait behavior.
pub(crate) async fn send_mcp_control_request(request: ControlRequest) -> Result<ControlResponse, McpControlError> {
    let budget = mcp_control_budget(&request);
    send_mcp_control_request_to(
        &control_socket_candidates(), request, ControlClient::current().as_ref(),
        std::time::Duration::from_secs(2), budget,
    ).await
}

fn mcp_control_budget(request: &ControlRequest) -> std::time::Duration {
    // Direct stdio clients have no outer relay timeout. This ceiling only
    // prevents an endless wait; lifecycle, network and plugin work can be slow.
    let ordinary = std::time::Duration::from_secs(300);
    if request.command == "browser_automation" {
        // A fresh daemon can spend 30 s applying the viewport, then 60 s
        // opening the page. Leave overhead inside the 120 s browser relay.
        return std::time::Duration::from_secs(105);
    }
    let wait_args = match request.command.as_str() {
        "tool_call" if request.params["name"] == "thread_wait" => Some(&request.params["arguments"]),
        // Older apps expose only the bare socket alias.
        "thread_wait" => Some(&request.params),
        _ => None,
    };
    if let Some(arguments) = wait_args {
        let wait = arguments["timeout_ms"].as_u64()
            .unwrap_or(crate::agent_control::wait::DEFAULT_WAIT_MS)
            .min(crate::agent_control::wait::MAX_OUTSIDE_WAIT_MS);
        return ordinary.max(std::time::Duration::from_millis(wait) + std::time::Duration::from_secs(15));
    }
    ordinary
}

#[derive(Debug)]
pub(crate) struct McpControlError {
    message: String,
    pub(crate) outcome_unknown: bool,
    // Present only for an admitted mutation whose deadline expired. False
    // means its original connection acknowledged completion or closed.
    pub(crate) pending_mutation: Option<tokio::sync::watch::Receiver<bool>>,
}

impl std::fmt::Display for McpControlError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        if self.outcome_unknown {
            // ControlError::from_text uses this prefix to preserve the non-retryable code.
            write!(f, "outcome_unknown: {}; the request outcome is unknown. Do not automatically retry a mutation", self.message)
        } else {
            f.write_str(&self.message)
        }
    }
}

impl std::error::Error for McpControlError {}

pub(crate) async fn send_mcp_control_request_to(
    candidates: &[PathBuf],
    request: ControlRequest,
    client: Option<&ControlClient>,
    connect_budget: std::time::Duration,
    total_budget: std::time::Duration,
) -> Result<ControlResponse, McpControlError> {
    let deadline = tokio::time::Instant::now() + total_budget;
    // One budget covers all fallback sockets, including Windows pipe retries.
    let connection = mcp_connect(Connection::open(candidates), connect_budget, deadline).await?;
    connection.mcp_exchange(request, client, deadline).await
}

async fn mcp_connect<T>(
    connect: impl std::future::Future<Output = Result<T, String>>,
    budget: std::time::Duration,
    deadline: tokio::time::Instant,
) -> Result<T, McpControlError> {
    tokio::time::timeout_at(deadline.min(tokio::time::Instant::now() + budget), connect).await
        .map_err(|_| "Timed out connecting to Codemux control endpoint".to_string())
        .and_then(|result| result)
        .map_err(|message| McpControlError { message, outcome_unknown: false, pending_mutation: None })
}

/// An older app ignores `client`, so a narrowed client would silently run
/// with full access. Ask the server's protocol version first, on the
/// connection the request then uses, and refuse. Nothing is remembered: a
/// long-lived `codemux mcp` may outlive its app, and the next connection may
/// reach an older build on the same socket.
async fn ensure_server_enforces_access<S: AsyncRead + AsyncWrite + Unpin>(connection: &mut Connection<S>) -> Result<(), String> {
    let probe = ControlEnvelope {
        request: ControlRequest { command: "status".into(), params: serde_json::json!({}) },
        client: None,
        owner_proof: None,
    };
    let status = connection.exchange(&probe).await?;
    if status.protocol_version < CONTROL_PROTOCOL_VERSION {
        return Err(crate::agent_control::ControlError::new(
            crate::agent_control::ErrorCode::ServerTooOld,
            "the running Codemux does not enforce --access; restart Codemux",
        )
        .to_string());
    }
    Ok(())
}

/// A client's connection to the control endpoint. Every server version
/// answers any number of request lines on one connection, in order, so the
/// access probe and the request share it.
struct Connection<S = transport::ClientStream> {
    lines: tokio::io::Lines<BufReader<tokio::io::ReadHalf<S>>>,
    writer: tokio::io::WriteHalf<S>,
}

impl Connection {
    /// Connects to the first candidate that accepts. A missing socket, or a
    /// stale one a crashed app left behind (connection refused), moves on to
    /// the next, so a dead `/run/user` socket never hides a live `/tmp` one.
    /// Any other error stops the search. The last error is reported.
    ///
    /// No existence check comes first: on Windows, opening a pipe name to
    /// look at it is itself a connection the server accepts.
    async fn open(candidates: &[PathBuf]) -> Result<Self, String> {
        Self::open_with(candidates, |path| async move { transport::connect(&path).await }).await
    }

    async fn open_with<F, Fut>(candidates: &[PathBuf], mut connect: F) -> Result<Self, String>
    where
        F: FnMut(PathBuf) -> Fut,
        Fut: std::future::Future<Output = std::io::Result<transport::ClientStream>>,
    {
        let mut last_error = None;
        for path in candidates {
            match connect(path.clone()).await {
                Ok(stream) => return Ok(Self::from_stream(stream)),
                Err(error) => {
                    let try_next = matches!(
                        error.kind(),
                        std::io::ErrorKind::NotFound | std::io::ErrorKind::ConnectionRefused
                    );
                    last_error = Some(error);
                    if !try_next {
                        break;
                    }
                }
            }
        }
        Err(match last_error {
            Some(error) => format!("Failed to connect to Codemux control endpoint: {error}"),
            None => "Control socket path unavailable".to_string(),
        })
    }
}

impl<S: AsyncRead + AsyncWrite + Unpin> Connection<S> {
    fn from_stream(stream: S) -> Self {
        let (reader, writer) = tokio::io::split(stream);
        Self { lines: BufReader::new(reader).lines(), writer }
    }

    async fn mcp_exchange(
        mut self, request: ControlRequest, client: Option<&ControlClient>, deadline: tokio::time::Instant,
    ) -> Result<ControlResponse, McpControlError>
    where
        S: Send + 'static,
    {
        let mutates = crate::control_identity::command_access(&request.command, &request.params)
            != crate::agent_control::Access::Read;
        let mut admitted = false;
        // Retain partial write progress so recovery can finish the line even
        // on transports, such as Windows pipes, without write-half shutdown.
        let mut pending_write = std::io::Cursor::new(Vec::new());
        let result = tokio::time::timeout_at(deadline, async {
            if client.is_some_and(ControlClient::narrows) {
                ensure_server_enforces_access(&mut self).await?;
            }
            self.exchange_admitted(&ControlEnvelope { request, client: client.cloned(), owner_proof: None }, &mut admitted, &mut pending_write).await
        }).await;
        match result {
            Ok(Ok(response)) => Ok(response),
            // A closed or invalid reply has no app-side work left to await.
            Ok(Err(message)) => Err(McpControlError { message, outcome_unknown: admitted, pending_mutation: None }),
            Err(_) => {
                let pending_mutation = if admitted && mutates {
                    let (completed, pending) = tokio::sync::watch::channel(true);
                    tokio::spawn(async move {
                        // Finish a partial line, then send EOF so the app
                        // resolves it. Read concurrently: a stalled write or
                        // shutdown must not hide a late reply or disconnect.
                        tokio::select! {
                            _ = async {
                                let _ = self.writer.write_all_buf(&mut pending_write).await;
                                let _ = self.writer.shutdown().await;
                            } => { let _ = self.lines.next_line().await; }
                            _ = self.lines.next_line() => {}
                        }
                        completed.send_replace(false);
                    });
                    Some(pending)
                } else {
                    None
                };
                Err(McpControlError {
                    message: "Timed out waiting for Codemux control exchange".into(),
                    outcome_unknown: admitted,
                    pending_mutation,
                })
            }
        }
    }

    /// One request line, one response line.
    async fn exchange(&mut self, envelope: &ControlEnvelope) -> Result<ControlResponse, String> {
        self.exchange_admitted(envelope, &mut false, &mut std::io::Cursor::new(Vec::new())).await
    }

    async fn exchange_admitted(
        &mut self, envelope: &ControlEnvelope, admitted: &mut bool, pending_write: &mut std::io::Cursor<Vec<u8>>,
    ) -> Result<ControlResponse, String> {
        let payload = serde_json::to_string(envelope).map_err(|error| error.to_string())?;
        *pending_write = std::io::Cursor::new(format!("{payload}\n").into_bytes());
        // The server also parses an unterminated final line at EOF. A
        // partial write may therefore be admitted when this socket closes;
        // conservatively track uncertainty as soon as writing starts.
        *admitted = true;
        self.writer
            .write_all_buf(pending_write)
            .await
            .map_err(|error| format!("Failed to send request: {error}"))?;

        let response = self
            .lines
            .next_line()
            .await
            .map_err(|error| format!("Failed to read response: {error}"))?
            .ok_or_else(|| "No response received from Codemux".to_string())?;

        serde_json::from_str(&response).map_err(|error| format!("Invalid response JSON: {error}"))
    }
}

/// Runs a request as the owner. Only tests call it: every socket request
/// goes through [`dispatch_socket_request`] with the caller it resolved.
#[cfg(test)]
pub(crate) async fn dispatch_request<R: Runtime>(app: &AppHandle<R>, request: ControlRequest) -> ControlResponse {
    dispatch_request_as(app, &SocketCaller::owner(), request).await
}

/// The caller registry tools run as. A registered agent needs its chat's
/// binding; an unverified socket peer has a separate read-only principal.
fn registry_caller(caller: &SocketCaller) -> Result<crate::agent_control::ControlCaller, String> {
    match caller {
        SocketCaller::Local(caller) => Ok(caller.clone()),
        SocketCaller::OwnerLocked | SocketCaller::Unverified => Ok(crate::agent_control::ControlCaller::unverified_socket()),
        SocketCaller::Agent { .. } => Err(crate::agent_control::ControlError::new(
            crate::agent_control::ErrorCode::AgentIdentityRequired,
            "This process runs under a Codemux agent; use your chat's own Codemux tools for thread control",
        )
        .to_string()),
    }
}

/// `web_remote_managed_shutdown` once its caller is authorized: only the
/// named run accepts, and the off settings must be on disk before the stop
/// is agreed to. A failed save changes nothing, keeps the server running and
/// is returned to the caller.
fn accept_managed_shutdown(
    own_run: Option<&str>,
    requested_run: &str,
    save_off: impl FnOnce() -> Result<bool, String>,
    stop: impl FnOnce(),
) -> Result<Value, String> {
    if own_run.filter(|run| !run.is_empty()) != Some(requested_run) {
        return Err(format!("invalid_target: {MANAGED_SHUTDOWN_OTHER_RUN}"));
    }
    let relay_was_on = save_off()?;
    stop();
    Ok(serde_json::json!({ "stopping": true, "relay_was_on": relay_was_on }))
}

/// The refusal of `web_remote_managed_shutdown` by a server that is not the
/// named run of the managed service. `codemux connect off` recognises it.
pub(crate) const MANAGED_SHUTDOWN_OTHER_RUN: &str = "This Codemux is not that run of codemux.service";

/// Whether `caller` may change the owner lock: `owner` now, with the
/// passphrase (`needs_passphrase`), or never (`refused`: agent processes).
fn owner_lock_standing(caller: &SocketCaller) -> &'static str {
    match caller.permits("owner_lock_set", crate::agent_control::Access::Admin) {
        Ok(()) => "owner",
        Err(error) if error.code == crate::agent_control::ErrorCode::OwnerProofRequired => "needs_passphrase",
        Err(_) => "refused",
    }
}

/// With the owner lock on, a registry write nested in `tool_call` (or a bare
/// socket alias) would only reach the registry as a read-only caller and be
/// refused there. Refuse it here instead, so the CLI knows to ask for the
/// passphrase.
fn locked_nested_write(caller: &SocketCaller, request: &ControlRequest) -> Option<crate::agent_control::ControlError> {
    use crate::agent_control::Access;

    if !matches!(caller, SocketCaller::OwnerLocked) {
        return None;
    }
    let (tool, arguments) = if request.command == "tool_call" {
        (request.params.get("name").and_then(Value::as_str), request.params.get("arguments"))
    } else if crate::agent_control::registry::is_socket_alias(&request.command) {
        (Some(request.command.as_str()), Some(&request.params))
    } else {
        return None;
    };
    let name = tool?;
    let writes = crate::agent_control::registry::lookup(name).is_some_and(|(_, spec)| spec.access() != Access::Read)
        || (name == "worktree_create"
            && arguments.and_then(|args| args.get("agent_preset_id")).is_some_and(|preset| !preset.is_null()));
    writes.then(|| crate::control_identity::owner_proof_required(name))
}

/// Absent or null params read as `{}`.
fn params_object(params: &Value) -> Value {
    if params.is_null() { serde_json::json!({}) } else { params.clone() }
}

/// `tool_call {name, arguments}`: any outside registry tool, by name. `data`
/// is the MCP CallToolResult, tool errors included; `ok:false` only for
/// malformed params, agent callers and unknown tools (`unknown_tool: …`).
async fn tool_call<R: Runtime>(
    app: &AppHandle<R>,
    caller: &crate::agent_control::ControlCaller,
    params: &Value,
) -> Result<Value, String> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Args {
        name: String,
        #[serde(default)]
        arguments: Value,
    }
    let args: Args = serde_json::from_value(params_object(params)).map_err(|error| {
        crate::agent_control::ControlError::new(crate::agent_control::ErrorCode::InvalidArguments, error.to_string()).to_string()
    })?;
    crate::agent_control::registry::call(app, caller, &args.name, params_object(&args.arguments))
        .await
        .map_err(|error| error.to_string())
}

/// `tools_list {}`: the outside catalog this caller may run, and who the
/// socket took it for.
fn tools_list(caller: &crate::agent_control::ControlCaller, params: &Value) -> Result<Value, String> {
    #[derive(Deserialize)]
    #[serde(deny_unknown_fields)]
    struct Args {}
    serde_json::from_value::<Args>(params_object(params)).map_err(|error| {
        crate::agent_control::ControlError::new(crate::agent_control::ErrorCode::InvalidArguments, error.to_string()).to_string()
    })?;
    Ok(serde_json::json!({
        "tools": crate::agent_control::registry::tools_for(caller),
        "caller": { "principal": caller.principal, "access": caller.access },
    }))
}

fn control_response(result: Result<Value, String>) -> ControlResponse {
    match result {
        Ok(data) => ControlResponse {
            ok: true,
            protocol_version: CONTROL_PROTOCOL_VERSION,
            data: Some(data),
            error: None,
        },
        Err(error) => ControlResponse {
            ok: false,
            protocol_version: CONTROL_PROTOCOL_VERSION,
            data: None,
            error: Some(error),
        },
    }
}

/// [`dispatch_socket_request`] for a caller tests construct directly, as if
/// it were this app process.
#[cfg(test)]
pub(crate) async fn dispatch_request_as<R: Runtime>(
    app: &AppHandle<R>,
    caller: &SocketCaller,
    request: ControlRequest,
) -> ControlResponse {
    dispatch_socket_request(app, caller, crate::owner_auth::OwnerGrant::App, request).await
}

/// Runs a request for `caller`: the access gate (`command_access` then
/// `SocketCaller::permits`), then the command's handler. `grant` is what the
/// caller's owner access rested on when it was authorized; owner-lock changes
/// apply only if the lock is still in that state.
async fn dispatch_socket_request<R: Runtime>(
    app: &AppHandle<R>,
    caller: &SocketCaller,
    grant: crate::owner_auth::OwnerGrant,
    request: ControlRequest,
) -> ControlResponse {
    let required = crate::control_identity::command_access(&request.command, &request.params);
    if let Err(error) = caller.permits(&request.command, required) {
        if let SocketCaller::Agent { kind, .. } = caller {
            crate::diagnostics::stderr_line(&format!(
                "[codemux::control] refused `{}` to an agent process ({kind}): {}",
                request.command, error.code
            ));
        }
        return control_response(Err(error.to_string()));
    }
    // Registry tools use their own access class for admission. Legacy writes
    // need a lease across their handler, including async worktree setup.
    let _shutdown_lease = if request.command != "tool_call"
        && !crate::agent_control::registry::is_socket_alias(&request.command)
    {
        match crate::web_remote::serve::ShutdownAdmission::admit(app) {
            Ok(lease) if required != crate::agent_control::Access::Read => lease,
            Ok(_) => None,
            Err(error) => return control_response(Err(crate::agent_control::ControlError::new(
                crate::agent_control::ErrorCode::AppUnavailable,
                error,
            ).to_string())),
        }
    } else {
        None
    };
    let result = match request.command.as_str() {
        "delegation_local_context" => match request.params.get("threadId").or_else(||request.params.get("thread_id")).and_then(Value::as_str) {
            Some(thread)=>crate::commands::delegation::delegation_local_context(app.clone(),thread.into()).await,
            None=>Err("threadId is required".into()),
        },
        "delegation_host_info" | "delegation_grants" | "delegation_authorize" | "delegation_revoke" | "delegate_task" | "delegation_list" | "delegation_read" | "delegation_cancel" | "delegation_respond" | "delegation_deliver" => crate::delegation::app::invoke(app, &request.command, request.params).await,
        // The bare aliases keep returning raw data or `code: message`.
        name if crate::agent_control::registry::is_socket_alias(name) => match registry_caller(caller) {
            Ok(caller) => crate::agent_control::execute(app, &caller, name, request.params.clone())
                .await.map_err(|error| error.to_string()),
            Err(refused) => Err(refused),
        },
        "tool_call" => match registry_caller(caller) {
            Ok(caller) => tool_call(app, &caller, &request.params).await,
            Err(refused) => Err(refused),
        },
        "tools_list" => registry_caller(caller).and_then(|caller| tools_list(&caller, &request.params)),
        "agent_connector_status" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)] struct Args {}
            serde_json::from_value::<Args>(request.params.clone()).map_err(|e|e.to_string())
                .and_then(|_|crate::mcp_connector::agent_connector_status(app.clone()))
                .and_then(|status|serde_json::to_value(status).map_err(|e|e.to_string()))
        }
        "agent_connector_set_config" => {
            // `port` omitted keeps the configured one.
            #[derive(Deserialize)] #[serde(deny_unknown_fields)]
            struct Args { enabled: bool, public_origin: Option<String>, #[serde(default)] port: Option<u16> }
            serde_json::from_value::<Args>(request.params.clone()).map_err(|e|e.to_string())
                .and_then(|args|crate::mcp_connector::agent_connector_set_config(app.clone(),args.enabled,args.public_origin,args.port))
                .and_then(|status|serde_json::to_value(status).map_err(|e|e.to_string()))
        }
        "agent_connector_issue" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)]
            struct Args { label: String, access: crate::agent_control::ControlAccess, #[serde(default)] expires_in_hours: Option<u32> }
            serde_json::from_value::<Args>(request.params.clone()).map_err(|e|e.to_string())
                .and_then(|args|crate::mcp_connector::agent_connector_issue(app.clone(),args.label,args.access,args.expires_in_hours))
                .and_then(|issued|serde_json::to_value(issued).map_err(|e|e.to_string()))
        }
        "agent_connector_revoke_all" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)] struct Args {}
            serde_json::from_value::<Args>(request.params.clone()).map_err(|e|e.to_string())
                .and_then(|_|crate::mcp_connector::agent_connector_revoke_all(app.clone()))
                .and_then(|status|serde_json::to_value(status).map_err(|e|e.to_string()))
        }
        "agent_connector_approve" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)]
            struct Args { request_id: String, access: crate::agent_control::ControlAccess }
            serde_json::from_value::<Args>(request.params.clone()).map_err(|e|e.to_string())
                .and_then(|args|crate::mcp_connector::agent_connector_approve(app.clone(),args.request_id,args.access))
                .and_then(|status|serde_json::to_value(status).map_err(|e|e.to_string()))
        }
        "agent_connector_deny" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)] struct Args { request_id: String }
            serde_json::from_value::<Args>(request.params.clone()).map_err(|e|e.to_string())
                .and_then(|args|crate::mcp_connector::agent_connector_deny(app.clone(),args.request_id))
                .and_then(|status|serde_json::to_value(status).map_err(|e|e.to_string()))
        }
        "agent_connector_revoke" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)] struct Args { client_id: String }
            serde_json::from_value::<Args>(request.params.clone()).map_err(|e|e.to_string())
                .and_then(|args|crate::mcp_connector::agent_connector_revoke(app.clone(),args.client_id))
                .and_then(|status|serde_json::to_value(status).map_err(|e|e.to_string()))
        }
        "status" => {
            let state: State<'_, AppStateStore> = app.state();
            let snap = state.snapshot();
            // Workspace summary: id + title + cwd for every open workspace.
            // Kept tight on purpose — a brain doing `app_status` wants a
            // one-line description per workspace, not the full git/tab
            // shape. Use `workspace_list` / `workspace_info` for the rest.
            let workspaces: Vec<Value> = snap
                .workspaces
                .iter()
                .map(|w| {
                    serde_json::json!({
                        "workspace_id": w.workspace_id.0,
                        "title": w.title,
                        "cwd": w.cwd,
                    })
                })
                .collect();
            // Focused pane: the active workspace's active surface's active
            // pane id. None when there's no open workspace.
            let focused_pane = snap
                .workspaces
                .iter()
                .find(|w| w.workspace_id == snap.active_workspace_id)
                .and_then(|w| {
                    w.surfaces
                        .iter()
                        .find(|s| s.surface_id == w.active_surface_id)
                        .map(|s| s.active_pane_id.0.clone())
                });
            Ok(serde_json::json!({
                "socket_path": control_socket_path().map(|path| path.display().to_string()),
                "protocol_version": CONTROL_PROTOCOL_VERSION,
                "app_version": env!("CARGO_PKG_VERSION"),
                "active_workspace_id": snap.active_workspace_id.0,
                "focused_pane_id": focused_pane,
                "workspaces": workspaces,
            }))
        }
        "agent_chat_scan_local_sessions" => {
            crate::local_session_import::agent_chat_scan_local_sessions(app.clone()).await
                .and_then(|r|serde_json::to_value(r).map_err(|e|e.to_string()))
        }
        "agent_chat_import_local_sessions" => {
            match request.params.get("source_ids").cloned().ok_or("source_ids_required".to_string())
                .and_then(|v|serde_json::from_value::<Vec<String>>(v).map_err(|e|e.to_string())) {
                Ok(ids)=>crate::local_session_import::agent_chat_import_local_sessions(app.clone(),ids).await
                    .and_then(|r|serde_json::to_value(r).map_err(|e|e.to_string())),
                Err(error)=>Err(error),
            }
        }
        "get_app_state" => {
            let state: State<'_, AppStateStore> = app.state();
            serde_json::to_value(state.snapshot()).map_err(|error| error.to_string())
        }
        "conversation_read" => (|| -> Result<Value, String> {
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let workspace_id = request
                .params
                .get("workspace_id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or("conversation_read requires a scoped workspace")?;
            let conversation_id = request
                .params
                .get("conversation_id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or("conversation_read requires `conversation_id`")?;
            let cursor = request.params.get("cursor").and_then(Value::as_i64);
            let limit = request
                .params
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(20) as u32;
            db.read_agent_chat_history_page(workspace_id, conversation_id, cursor, limit)
                .and_then(|page| serde_json::to_value(page).map_err(|error| error.to_string()))
        })(),
        "conversation_search" => (|| -> Result<Value, String> {
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let workspace_id = request
                .params
                .get("workspace_id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or("conversation_search requires a scoped workspace")?;
            let conversation_id = request
                .params
                .get("conversation_id")
                .and_then(Value::as_str)
                .filter(|value| !value.is_empty())
                .ok_or("conversation_search requires `conversation_id`")?;
            let query = request
                .params
                .get("query")
                .and_then(Value::as_str)
                .filter(|value| !value.trim().is_empty())
                .ok_or("conversation_search requires `query`")?;
            let limit = request
                .params
                .get("limit")
                .and_then(Value::as_u64)
                .unwrap_or(12) as u32;
            db.search_agent_chat_history(workspace_id, conversation_id, query, limit)
                .and_then(|hits| serde_json::to_value(hits).map_err(|error| error.to_string()))
        })(),
        "create_workspace" => {
            // Backs the legacy `workspace_create` stdio tool. It always
            // creates, and takes focus unless `select: false` asks it not to
            // (registry `workspace_create` is the no-focus door).
            let path = request.params.get("path").and_then(Value::as_str).map(str::to_string);
            let select = request.params.get("select").and_then(Value::as_bool).unwrap_or(true);
            crate::workspace_service::WorkspaceService::new(app)
                .open(crate::workspace_service::OpenWorkspace { path, select, reuse_open: false, reserved_id: None })
                .await
                .and_then(|opened| serde_json::to_value(opened).map_err(|error| error.to_string()))
        }
        "split_pane" => {
            let state: State<'_, AppStateStore> = app.state();
            let pane_id = request.params.get("pane_id").and_then(Value::as_str).unwrap_or_default();
            let direction = request.params.get("direction").and_then(Value::as_str).unwrap_or("horizontal");
            crate::commands::workspace::split_pane_impl(
                app.clone(),
                &state,
                pane_id.to_string(),
                direction.to_string(),
            )
            .map(|session_id| serde_json::json!({ "session_id": session_id }))
        }
        "apply_preset" => {
            let state: State<'_, AppStateStore> = app.state();
            let pty_state: State<'_, crate::terminal::PtyState> = app.state();
            let presets: State<'_, crate::presets::PresetStoreState> = app.state();
            let workspace_id = request.params.get("workspace_id").and_then(Value::as_str).unwrap_or_default().to_string();
            let preset_id = request.params.get("preset_id").and_then(Value::as_str).unwrap_or_default().to_string();
            let override_mode = request.params.get("override_mode").and_then(Value::as_str).map(String::from);
            let initial_prompt = request.params.get("initial_prompt").and_then(Value::as_str).map(String::from);
            let select = request.params.get("select").and_then(Value::as_bool);
            let fresh_terminal = request.params.get("fresh_terminal").and_then(Value::as_bool);
            let target_tab_id = request.params.get("target_tab_id").and_then(Value::as_str).map(String::from);
            let model_selection = request
                .params
                .get("model_selection")
                .cloned()
                .and_then(|v| {
                    serde_json::from_value(v)
                        .map_err(|e| {
                            eprintln!(
                                "[control] apply_preset: ignoring malformed model_selection: {e}"
                            )
                        })
                        .ok()
                });
            crate::commands::presets::apply_preset(
                app.clone(),
                state,
                pty_state,
                presets,
                workspace_id,
                preset_id,
                override_mode,
                initial_prompt,
                model_selection,
                select,
                fresh_terminal,
                target_tab_id,
            )
            .map(|partial| match partial {
                Some(partial) => serde_json::json!({
                    "ok": false,
                    "partial": partial,
                }),
                None => serde_json::json!({ "ok": true }),
            })
        }
        "create_worktree_workspace" => {
            // Backs the legacy `worktree_create` stdio tool: git worktree,
            // workspace and layout, PTYs, setup scripts and an
            // optional preset launch with its prompt, in one call. Params are
            // read as leniently as they always were; the defaults are a new
            // branch from the repository's default branch, one terminal, and
            // focus on the new workspace unless `select: false`.
            let text = |key: &str| request.params.get(key).and_then(Value::as_str).map(str::to_string);
            let required = |key: &str| text(key).ok_or_else(|| format!("Missing required parameter: {key}"));
            let model_selection = request.params.get("model_selection").cloned().and_then(|value| {
                serde_json::from_value(value)
                    .map_err(|error| {
                        eprintln!("[control] create_worktree_workspace: ignoring malformed model_selection: {error}")
                    })
                    .ok()
            });
            match (required("repo_path"), required("branch")) {
                (Ok(repo_path), Ok(branch)) => {
                    let args = crate::workspace_service::WorktreeArgs {
                        repo_path,
                        branch,
                        new_branch: request.params.get("new_branch").and_then(Value::as_bool),
                        base: text("base"),
                        start_from_origin: None,
                        layout: text("layout"),
                        agent_preset_id: text("agent_preset_id"),
                        initial_prompt: text("initial_prompt"),
                        pr_number: request.params.get("pr_number").and_then(Value::as_u64).map(|n| n as u32),
                        select: request.params.get("select").and_then(Value::as_bool).unwrap_or(true),
                        client_request_id: None,
                    };
                    match args.into_request(model_selection, None).await {
                        Ok(worktree) => crate::workspace_service::WorkspaceService::new(app)
                            .create_worktree(worktree)
                            .await
                            // `adopted` is true when a live workspace already
                            // held the checkout and was returned instead (any
                            // initial_prompt was dropped).
                            .and_then(|created| serde_json::to_value(created).map_err(|error| error.to_string())),
                        Err(error) => Err(error),
                    }
                }
                (Err(error), _) | (_, Err(error)) => Err(error),
            }
        }
        "get_presets" => {
            // Phase 1.5: backs the `preset_list` MCP tool. Returns the
            // preset registry enriched with `commands_available` so the
            // brain can pre-filter to agents whose CLI is actually on
            // PATH before calling `preset_apply` or `worktree_create`.
            let presets: State<'_, crate::presets::PresetStoreState> = app.state();
            let entries = crate::commands::presets::list_presets_with_availability(&presets);
            Ok(serde_json::json!({ "presets": entries }))
        }
        "create_browser_pane" => {
            let state: State<'_, AppStateStore> = app.state();
            let pane_id = request.params.get("pane_id").and_then(Value::as_str).unwrap_or_default();
            let url = request.params.get("url").and_then(Value::as_str).map(String::from);
            crate::commands::browser::create_browser_pane_impl(
                app.clone(),
                &state,
                pane_id.to_string(),
                url,
            )
            .map(|created_pane_id| serde_json::json!({ "pane_id": created_pane_id }))
        }
        "open_url" => {
            let state: State<'_, AppStateStore> = app.state();
            let browser_id = request.params.get("browser_id").and_then(Value::as_str).unwrap_or_default();
            let url = request.params.get("url").and_then(Value::as_str).unwrap_or_default();
            crate::commands::browser::browser_open_url_impl(
                app.clone(),
                &state,
                browser_id.to_string(),
                url.to_string(),
            )
            .map(|_| serde_json::json!({ "browser_id": browser_id, "url": url }))
        }
        "notify" => {
            let state: State<'_, AppStateStore> = app.state();
            let message = request.params.get("message").and_then(Value::as_str).unwrap_or("Attention needed");
            let level = request.params.get("level").and_then(Value::as_str).unwrap_or("attention");
            state
                .add_notification(
                    None,
                    None,
                    message.to_string(),
                    crate::state::NotificationLevel::from_str_or_attention(level),
                )
                .map(|notification_id| {
                    crate::state::emit_app_state(app);
                    serde_json::json!({ "notification_id": notification_id })
                })
        }
        "write_terminal" => {
            let pty_state: State<'_, PtyState> = app.state();
            let app_state: State<'_, AppStateStore> = app.state();
            let session_id = request.params.get("session_id").and_then(Value::as_str).map(str::to_string);
            let data = request.params.get("data").and_then(Value::as_str).unwrap_or_default().to_string();
            crate::terminal::write_to_pty(pty_state, app_state, data, session_id)
                .await
                .map(|_| serde_json::json!({ "written": true }))
        }
        "read_terminal" => {
            let pty_state: State<'_, PtyState> = app.state();
            let app_state: State<'_, AppStateStore> = app.state();
            let session_id = request
                .params
                .get("session_id")
                .and_then(Value::as_str)
                .map(str::to_string);
            // `lines` is optional and capped inside `read_terminal_output` so a
            // hostile or sloppy caller can't ask for 10M lines. We accept any
            // non-negative integer and let the helper clamp to its own
            // READ_TERMINAL_MAX_LINES.
            let lines = request
                .params
                .get("lines")
                .and_then(Value::as_u64)
                .map(|n| n as usize);
            crate::terminal::read_terminal_output(
                pty_state.inner(),
                app_state.inner(),
                lines,
                session_id,
            )
            .and_then(|out| serde_json::to_value(out).map_err(|e| e.to_string()))
        }
        "activate_workspace" => {
            let state: State<'_, AppStateStore> = app.state();
            let workspace_id = request
                .params
                .get("workspace_id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| "Missing required parameter: workspace_id".to_string());
            workspace_id.and_then(|ws_id| {
                // Reuse the in-app workspace-switch path so the socket / MCP
                // surface gets identical side effects: git refresh, PTY
                // hydration, app-state emit, and queued ui-state persistence. See
                // `activate_workspace_impl` for the full breakdown.
                crate::commands::workspace::activate_workspace_impl(
                    app.clone(),
                    &state,
                    ws_id.clone(),
                )
                .map(|_| serde_json::json!({ "workspace_id": ws_id, "activated": true }))
            })
        }
        "close_workspace" => {
            // Backs the legacy `workspace_close` stdio tool, through the
            // desktop close dialog's teardown and deletion guards. Closing
            // never removes a worktree unless asked to.
            let flag = |key: &str| request.params.get(key).and_then(Value::as_bool).unwrap_or(false);
            match request.params.get("workspace_id").and_then(Value::as_str) {
                Some(workspace_id) => crate::workspace_service::WorkspaceService::new(app)
                    .close(crate::workspace_service::CloseWorkspace {
                        workspace_id: workspace_id.to_string(),
                        remove_worktree: flag("delete_worktree"),
                        delete_branch: flag("delete_branch"),
                        force: flag("force_delete"),
                        // As the desktop dialog.
                        commits: crate::workspace_service::CommitLoss::Allow,
                    })
                    .await
                    .and_then(|closed| serde_json::to_value(closed).map_err(|error| error.to_string())),
                None => Err("Missing required parameter: workspace_id".to_string()),
            }
        }
        "archive_workspace" => {
            // Backs the `workspace_archive` MCP tool. Same close path as
            // `close_workspace` (teardown, PTY termination) but with the
            // worktree/files/branch guaranteed untouched, plus an archive
            // entry so the workspace can be restored later.
            let state: State<'_, AppStateStore> = app.state();
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let workspace_id = request
                .params
                .get("workspace_id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| "Missing required parameter: workspace_id".to_string());
            match workspace_id {
                Ok(ws_id) => crate::commands::workspace::archive_workspace_impl(
                    app.clone(),
                    &state,
                    &db,
                    ws_id.clone(),
                )
                .await
                .map(|archive_id| {
                    serde_json::json!({
                        "workspace_id": ws_id,
                        "archive_id": archive_id,
                        "archived": true,
                    })
                }),
                Err(e) => Err(e),
            }
        }
        "unarchive_workspace" => {
            // Backs the `workspace_unarchive` MCP tool. Restores through
            // the same creation paths the in-app flows use (worktree
            // create / add-repository), then activates the result.
            let state: State<'_, AppStateStore> = app.state();
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let pty_state: State<'_, PtyState> = app.state();
            let presets: State<'_, crate::presets::PresetStoreState> = app.state();
            let archive_id = request
                .params
                .get("archive_id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| "Missing required parameter: archive_id".to_string());
            match archive_id {
                Ok(aid) => crate::commands::workspace::unarchive_workspace_impl(
                    app.clone(),
                    &state,
                    &db,
                    &pty_state,
                    &presets,
                    aid.clone(),
                )
                .await
                .map(|workspace_id| {
                    serde_json::json!({
                        "archive_id": aid,
                        "workspace_id": workspace_id,
                        "restored": true,
                    })
                }),
                Err(e) => Err(e),
            }
        }
        "list_archived_workspaces" => {
            // Backs the `workspace_archive_list` MCP tool. Entries come
            // straight from state — same data the frontend's archive UI
            // renders — via the narrow accessor (no full-snapshot clone).
            let state: State<'_, AppStateStore> = app.state();
            serde_json::to_value(state.archived_workspaces_list())
                .map(|entries| serde_json::json!({ "archived_workspaces": entries }))
                .map_err(|e| e.to_string())
        }
        "close_pane" => {
            // Phase 1.6: backs the `pane_close` MCP tool. Wraps the
            // existing `close_pane_impl`. State-layer `close_pane`
            // handles the last-pane case by removing the surface + tab;
            // workspace stays open until explicitly closed.
            let pane_id = request
                .params
                .get("pane_id")
                .and_then(Value::as_str)
                .map(str::to_string)
                .ok_or_else(|| "Missing required parameter: pane_id".to_string());
            match pane_id {
                Ok(pid) => {
                    let app = app.clone();
                    tauri::async_runtime::spawn_blocking(move || {
                        let state = app.state::<AppStateStore>();
                        crate::commands::workspace::close_pane_impl(app.clone(), &state, pid.clone())
                    .map(|removed_session_id| {
                        serde_json::json!({
                            "pane_id": pid,
                            "closed": true,
                            "removed_session_id": removed_session_id,
                        })
                    })
                    }).await.map_err(|error| error.to_string()).and_then(|result| result)
                }
                Err(error) => Err(error),
            }
        }
        // ── Monitoring (provider-agnostic) ───────────────────────────────
        //
        // The escape hatch that makes the Monitoring status work for agents
        // Codemux has no event stream for. A terminal agent, a Codex/OpenCode
        // chat agent, anything with a shell: run `codemux monitor start` and
        // the pane reads as monitoring until `codemux monitor stop`.
        //
        // Pane resolution is `resolve_monitor_pane`'s job (explicit pane id →
        // the workspace's active pane → its first pane). Both commands echo
        // back the pane they acted on so a script can see what it hit.
        "monitor_start" => {
            let state: State<'_, AppStateStore> = app.state();
            let pane_id = request.params.get("pane_id").and_then(Value::as_str);
            let workspace_id = request.params.get("workspace_id").and_then(Value::as_str);
            let reason = request
                .params
                .get("reason")
                .and_then(Value::as_str)
                .filter(|r| !r.trim().is_empty())
                .map(|r| r.trim().to_string());
            match state.resolve_monitor_pane(pane_id, workspace_id) {
                Some(pane_id) => {
                    let changed = state.start_manual_monitor(&pane_id, reason.clone());
                    if changed {
                        crate::state::emit_app_state(app);
                    }
                    Ok(serde_json::json!({
                        "pane_id": pane_id,
                        "monitoring": true,
                        "reason": reason,
                        "changed": changed,
                    }))
                }
                None => Err("No pane found to monitor".to_string()),
            }
        }
        "monitor_stop" => {
            let state: State<'_, AppStateStore> = app.state();
            let pane_id = request.params.get("pane_id").and_then(Value::as_str);
            let workspace_id = request.params.get("workspace_id").and_then(Value::as_str);
            match state.resolve_monitor_pane(pane_id, workspace_id) {
                Some(pane_id) => {
                    let changed = state.stop_manual_monitor(&pane_id);
                    if changed {
                        crate::state::emit_app_state(app);
                    }
                    Ok(serde_json::json!({
                        "pane_id": pane_id,
                        "monitoring": false,
                        "changed": changed,
                    }))
                }
                None => Err("No pane found to stop monitoring".to_string()),
            }
        }
        "monitor_status" => {
            let state: State<'_, AppStateStore> = app.state();
            let pane_id = request.params.get("pane_id").and_then(Value::as_str);
            let workspace_id = request.params.get("workspace_id").and_then(Value::as_str);
            match state.resolve_monitor_pane(pane_id, workspace_id) {
                Some(pane_id) => {
                    let manual = state.manual_monitor_reason(&pane_id);
                    // Report the EFFECTIVE status (the snapshot the sidebar
                    // reads), not the flag: a pane can be monitoring because
                    // its provider's watch loops say so, with no flag at all.
                    let status = state.snapshot().pane_statuses.get(&pane_id).cloned();
                    Ok(serde_json::json!({
                        "pane_id": pane_id,
                        "monitoring": status == Some(crate::state::PaneStatus::Monitoring),
                        "manual": manual.is_some(),
                        "reason": manual.flatten(),
                        "status": status,
                    }))
                }
                None => Err("No pane found".to_string()),
            }
        }
        "port_list" => {
            let state: State<'_, AppStateStore> = app.state();
            let workspace_filter = request
                .params
                .get("workspace_id")
                .and_then(Value::as_str)
                .map(str::to_string);
            let snap = state.snapshot();
            // Filter on `workspace_id` when provided; otherwise return every
            // detected port. `detected_ports` carries the same fields as
            // `ports::PortInfo` plus the workspace association the detector
            // assigns, so the wire payload is identical to what the UI's
            // ports panel sees.
            let ports = filter_ports_by_workspace(&snap.detected_ports, workspace_filter.as_deref());
            serde_json::to_value(&ports)
                .map(|ports_json| serde_json::json!({ "ports": ports_json }))
                .map_err(|e| e.to_string())
        }
        "browser_automation" => {
            let state: State<'_, AppStateStore> = app.state();
            let agent_browser: State<'_, crate::agent_browser::AgentBrowserManager> = app.state();
            let observability: State<'_, crate::observability::ObservabilityStore> = app.state();
            let requested_workspace_id = request.params
                .get("workspace_id")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let cwd_hint = request.params
                .get("cwd")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let (workspace_id, cwd_resolved) = resolve_browser_workspace_id(
                &state.snapshot().workspaces,
                requested_workspace_id,
                cwd_hint,
            );

            let action_kind = request.params.get("action")
                .and_then(|v| v.get("kind"))
                .and_then(Value::as_str)
                .unwrap_or("open_url")
                .to_string();

            eprintln!(
                "[codemux::browser] handler received action={action_kind} workspace_id={workspace_id} cwd_resolved={cwd_resolved}"
            );

            let params = request.params.get("action").cloned().unwrap_or(Value::Null);

            // A read-only status query must use an existing session. The
            // shared command path below allocates one and may create a pane.
            if action_kind == "viewport_status" {
                let cli_session_name = if !workspace_id.is_empty() {
                    state.snapshot().agent_browser_sessions.iter()
                        .find(|session| session.workspace_id.0 == workspace_id)
                        .map(|session| session.cli_session_name.clone())
                        .ok_or_else(|| format!("Browser session for workspace {workspace_id} is not streaming"))
                } else {
                    Ok(resolve_browser_id(&app, "default"))
                };
                let result = match cli_session_name {
                    Ok(session) => match agent_browser.verified_stream_identity(&session).await {
                        Ok(identity) => crate::stream_input::get_viewport(identity)
                            .await
                            .map(|(width, height)| serde_json::json!({ "viewport_width": width, "viewport_height": height })),
                        Err(error) => Err(error),
                    },
                    Err(error) => Err(error),
                };
                return control_response(result);
            }

            // Resolve the CLI session name to use for agent-browser commands.
            let cli_session_name = if !workspace_id.is_empty() {
                // Allocate the stream port keyed by `cli_session_name`
                // directly, not by `workspace_id` plus an `ensure_port` alias.
                //
                // The old flow allocated against `workspace_id`, then
                // mirrored the port into the manager under
                // `cli_session_name` via `ensure_port`. That left two
                // HashMap entries pinning the same port, which `close()`
                // could not fully reap (it only removed the key it was
                // passed) — every workspace churn leaked a phantom slot
                // and eventually exhausted or aliased the 9223–9299
                // range. Allocating against `cli_session_name` from the
                // start removes the alias entirely.
                //
                // We resolve the agent session once with a placeholder
                // port (the previously-stored value, or
                // `DEFAULT_STREAM_PORT` for the very first call) so we
                // know the canonical `cli_session_name`, then allocate
                // for real and write the actual port back into state so the
                // frontend's reactive `stream_url` reflects reality.
                let existing_port =
                    state.agent_browser_stream_port_for_workspace(&workspace_id);
                let placeholder_port = existing_port
                    .unwrap_or(crate::agent_browser::DEFAULT_STREAM_PORT);
                let session_for_naming = state.resolve_agent_browser_session(
                    &workspace_id,
                    placeholder_port,
                );
                // `resolve_` inserts a record when none existed (but not for a
                // workspace that is already gone), so the state is checked
                // again rather than assumed.
                let session_created = existing_port.is_none()
                    && state
                        .agent_browser_stream_port_for_workspace(&workspace_id)
                        .is_some();
                let stream_port = agent_browser
                    .allocate_port(&session_for_naming.cli_session_name)
                    .await
                    .unwrap_or(crate::agent_browser::DEFAULT_STREAM_PORT);

                // Persist the real port back into the agent session so
                // the frontend's `stream_url` is reactive when the port
                // gets re-allocated after a teardown/respawn.
                let port_changed = state
                    .update_agent_browser_stream_port(&workspace_id, stream_port)
                    .unwrap_or(false);
                let agent_session = state.resolve_agent_browser_session(
                    &workspace_id,
                    stream_port,
                );

                // The emits further down are scoped to the action kinds that
                // create or attach a pane, so a screenshot/click/type action —
                // or an `open_url` that hits neither branch — would leave the
                // new session record and the moved `stream_url` unrendered.
                if session_created || port_changed {
                    crate::state::schedule_emit_app_state(&app);
                }

                // In GUI-mode background browsing, when the Agent Chat GUI
                // beta is on, the agent's browser session must stay detached.
                // The frontend renders it as an inline chip + context-bar
                // indicator instead of splitting the chat into a pane.
                // The flag-off path keeps today's split-pane behavior.
                let gui_background_mode = observability.agent_chat_enabled();

                // Auto-create a browser pane if no pane is attached and user hasn't dismissed it
                // — unless GUI-mode background browsing suppresses it (see above).
                let should_create = should_create_browser_pane(
                    agent_session.is_surfaced(),
                    agent_session.user_dismissed,
                    gui_background_mode,
                );

                if gui_background_mode {
                    // Mark the session live even though no pane will be
                    // attached, so the frontend's "background session is
                    // live" chip/indicator can key off `is_active` the
                    // same way an attached session does. Emit immediately
                    // so the chip/indicator appear without waiting for a
                    // later `open` action to trigger the next emit.
                    state.mark_agent_browser_active(&workspace_id);
                    crate::state::emit_app_state(&app);
                }

                if should_create {
                    let target_pane_id = {
                        let snap = state.snapshot();
                        snap.workspaces.iter()
                            .find(|w| w.workspace_id.0 == workspace_id)
                            .and_then(|w| w.surfaces.iter().find(|s| s.surface_id == w.active_surface_id))
                            .map(|s| s.active_pane_id.0.clone())
                    };
                    if let Some(pane_id) = target_pane_id {
                        // Save the user's current workspace so we can restore it after
                        // create_browser_pane (which sets active_workspace_id).
                        let user_workspace = state.snapshot().active_workspace_id.clone();

                        let url = params.get("url")
                            .and_then(Value::as_str)
                            .map(String::from);
                        match state.create_browser_pane(&pane_id, url.as_deref()) {
                            Ok((new_pane_id, new_browser_id)) => {
                                // Mark the browser session as agent-backed BEFORE
                                // emitting state so the pane starts its screencast
                                // daemon with the agent's session name.
                                state.set_browser_agent_session_name(
                                    &new_browser_id,
                                    agent_session.cli_session_name.clone(),
                                );
                                let _ = state.attach_agent_browser_to_pane(
                                    &workspace_id,
                                    &new_pane_id,
                                    &new_browser_id,
                                );
                                // Restore the user's workspace — don't steal focus.
                                state.activate_workspace(&user_workspace.0);
                                crate::state::emit_app_state(&app);
                            }
                            Err(_e) => {}
                        }
                    }
                }

                // Track URL on the agent session for reconnection, and sync
                // to the browser_sessions entry so the frontend URL bar updates.
                if action_kind == "open" {
                    if let Some(url) = params.get("url").and_then(Value::as_str) {
                        let _ = state.update_agent_browser_url(&workspace_id, url.to_string());
                        // Re-read the session to get the current browser_id (may have
                        // been set by attach_agent_browser_to_pane in the create block).
                        let current_session = state.resolve_agent_browser_session(
                            &workspace_id,
                            stream_port,
                        );
                        if let Some(bid) = current_session.browser_id.as_ref() {
                            let _ = state.update_browser_url(&bid.0, url.to_string());
                        }
                        crate::state::emit_app_state(&app);
                    }
                }

                agent_session.cli_session_name
            } else {
                // Legacy global path: no workspace context (backward compat).
                //
                // The GUI-mode background-browsing gate deliberately does
                // NOT apply here. This path has no resolved `workspace_id`,
                // so no `AgentBrowserSession` exists to mark active — the
                // background chip / context-bar indicator / peek overlay
                // all key off a workspace's `agent_browser_sessions` entry
                // and could never surface this browser. Suppressing the
                // pane would therefore leave the browser running completely
                // invisibly (no pane, no chip, no way to view or promote);
                // a visible pane is the only safe behavior. See
                // `should_create_legacy_browser_pane` for the unit-tested
                // decision.
                if should_create_legacy_browser_pane(
                    state.snapshot().browser_sessions.is_empty(),
                    observability.agent_chat_enabled(),
                ) {
                    let active_pane_id = {
                        let snap = state.snapshot();
                        snap.workspaces.iter()
                            .find(|w| w.workspace_id == snap.active_workspace_id)
                            .and_then(|w| w.surfaces.iter()
                                .find(|s| s.surface_id == w.active_surface_id))
                            .map(|s| s.active_pane_id.0.clone())
                    };
                    if let Some(pane_id) = active_pane_id {
                        let url = params.get("url")
                            .and_then(Value::as_str)
                            .map(String::from);
                        let _ = crate::commands::browser::create_browser_pane_impl(
                            app.clone(), &state, pane_id, url,
                        );
                    }
                }
                resolve_browser_id(&app, "default")
            };

            let result = match action_kind.as_str() {
                // Direct stream and OS input share the browser confirmation
                // lifecycle gate before resolving a port or sending input.
                "click_at" | "type_at" | "scroll_at" | "key_press" | "drag" | "click_os" | "type_os" => {
                    agent_browser.run_direct_input_action(&cli_session_name, &action_kind, params)
                        .await
                        .and_then(|result| serde_json::to_value(result).map_err(|error| error.to_string()))
                }
                // Tier 1: existing agent-browser CLI path
                _ => {
                    agent_browser.run_command(&cli_session_name, &action_kind, params)
                        .await
                        .and_then(|result| serde_json::to_value(result).map_err(|error| error.to_string()))
                }
            };

            // A successful `close` ends the browser session — mirror that
            // into the workspace's `AgentBrowserSession` so the GUI-mode
            // background chip / context-bar indicator / peek overlay (which
            // key off `is_active`) stop showing LIVE. Without this the
            // session stayed `is_active: true` forever, since only
            // `attach_agent_browser_to_pane` / `mark_agent_browser_active`
            // ever touched the flag. Scoped to the workspace path — the
            // legacy no-workspace path has no `AgentBrowserSession`.
            if action_kind == "close" && result.is_ok() && !workspace_id.is_empty() {
                if state.mark_agent_browser_inactive(&workspace_id) {
                    crate::state::emit_app_state(&app);
                }
            }

            result
        }
        "get_project_memory" => memory::get_project_memory(
            request.params
                .get("project_root")
                .and_then(Value::as_str)
                .map(str::to_string),
        )
        .and_then(|snapshot| serde_json::to_value(snapshot).map_err(|error| error.to_string())),
        "update_project_memory" => {
            let project_root = request
                .params
                .get("project_root")
                .and_then(Value::as_str)
                .map(str::to_string);
            match serde_json::from_value::<memory::ProjectMemoryUpdate>(
                request.params.get("update").cloned().unwrap_or(Value::Null),
            ) {
                Ok(update) => memory::update_project_memory(project_root, update)
                    .and_then(|snapshot| serde_json::to_value(snapshot).map_err(|error| error.to_string())),
                Err(error) => Err(format!("Invalid project memory update: {error}")),
            }
        }
        "add_project_memory_entry" => {
            let project_root = request
                .params
                .get("project_root")
                .and_then(Value::as_str)
                .map(str::to_string);
            match (
                serde_json::from_value::<memory::MemoryEntryKind>(
                    request.params.get("kind").cloned().unwrap_or(Value::Null),
                ),
                serde_json::from_value::<memory::MemorySource>(
                    request.params.get("source").cloned().unwrap_or(Value::Null),
                ),
            ) {
                (Ok(kind), Ok(source)) => {
                    let content = request
                        .params
                        .get("content")
                        .and_then(Value::as_str)
                        .unwrap_or_default()
                        .to_string();
                    let tags = request
                        .params
                        .get("tags")
                        .and_then(Value::as_array)
                        .map(|values| values.iter().filter_map(Value::as_str).map(str::to_string).collect())
                        .unwrap_or_else(Vec::new);
                    let tool_name = request.params.get("tool_name").and_then(Value::as_str).map(str::to_string);
                    let session_label = request.params.get("session_label").and_then(Value::as_str).map(str::to_string);

                    memory::add_memory_entry(project_root, kind, source, content, tags, tool_name, session_label)
                        .and_then(|snapshot| serde_json::to_value(snapshot).map_err(|error| error.to_string()))
                }
                (Err(error), _) => Err(format!("Invalid memory kind: {error}")),
                (_, Err(error)) => Err(format!("Invalid memory source: {error}")),
            }
        }
        "generate_handoff" => memory::generate_handoff_packet(
            request.params
                .get("project_root")
                .and_then(Value::as_str)
                .map(str::to_string),
        )
        .and_then(|packet| serde_json::to_value(packet).map_err(|error| error.to_string())),
        "rebuild_index" => {
            let project_root = request
                .params
                .get("project_root")
                .and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| {
                    let state: State<'_, crate::state::AppStateStore> = app.state();
                    state.active_workspace_cwd().map(|(_, cwd)| cwd)
                });
            let store: State<'_, indexing::ProjectIndexStore> = app.state();
            indexing::rebuild_index(&store, project_root)
                .and_then(|snapshot| serde_json::to_value(snapshot).map_err(|error| error.to_string()))
        }
        "index_status" => {
            let store: State<'_, indexing::ProjectIndexStore> = app.state();
            serde_json::to_value(store.status()).map_err(|error| error.to_string())
        }
        "search_index" => {
            let store: State<'_, indexing::ProjectIndexStore> = app.state();
            let query = request
                .params
                .get("query")
                .and_then(Value::as_str)
                .unwrap_or_default();
            let limit = request.params.get("limit").and_then(Value::as_u64).map(|value| value as usize);
            serde_json::to_value(indexing::search_index(&store, query, limit))
                .map_err(|error| error.to_string())
        }
        "list_github_issues" => {
            let state: State<'_, AppStateStore> = app.state();
            let repo_path = resolve_control_repo_path(app, &state, &request.params);
            let search = request.params.get("search").and_then(Value::as_str);
            crate::github::list_github_issues(std::path::Path::new(&repo_path), search)
                .and_then(|issues| serde_json::to_value(issues).map_err(|e| e.to_string()))
        }
        "get_github_issue" => {
            let state: State<'_, AppStateStore> = app.state();
            let repo_path = resolve_control_repo_path(app, &state, &request.params);
            let number = request.params.get("number").and_then(Value::as_u64)
                .ok_or_else(|| "Missing required parameter: number".to_string());
            number.and_then(|n| {
                crate::github::get_github_issue(std::path::Path::new(&repo_path), n)
                    .and_then(|issue| serde_json::to_value(issue).map_err(|e| e.to_string()))
            })
        }
        "link_workspace_issue" => {
            let state: State<'_, AppStateStore> = app.state();
            let workspace_id = request.params.get("workspace_id").and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| state.active_workspace_cwd().map(|(id, _)| id))
                .ok_or_else(|| "No workspace_id and no active workspace".to_string());
            let number = request.params.get("number").and_then(Value::as_u64)
                .ok_or_else(|| "Missing required parameter: number".to_string());
            workspace_id.and_then(|ws_id| {
                number.and_then(|num| {
                    let cwd = {
                        let snap = state.snapshot();
                        snap.workspaces.iter()
                            .find(|w| w.workspace_id.0 == ws_id)
                            .map(|ws| ws.project_root.clone().unwrap_or_else(|| ws.cwd.clone()))
                            .ok_or_else(|| format!("No workspace found: {ws_id}"))
                    };
                    cwd.and_then(|cwd| {
                        crate::github::get_github_issue(std::path::Path::new(&cwd), num)
                            .map(|issue| {
                                let title = issue.title.clone();
                                let linked = crate::github::LinkedIssue {
                                    number: issue.number,
                                    title: issue.title,
                                    state: issue.state,
                                    labels: issue.labels,
                                };
                                state.link_workspace_issue(&ws_id, linked);
                                crate::state::emit_app_state(app);
                                serde_json::json!({ "linked": true, "issue_number": num, "title": title })
                            })
                    })
                })
            })
        }
        "rerun_setup" => {
            let state: State<'_, AppStateStore> = app.state();
            let workspace_id = request.params.get("workspace_id").and_then(Value::as_str)
                .map(str::to_string)
                .or_else(|| state.active_workspace_cwd().map(|(id, _)| id))
                .ok_or_else(|| "No workspace_id and no active workspace".to_string());
            let target = workspace_id.and_then(|ws_id| {
                let snapshot = state.snapshot();
                let ws = snapshot.workspaces.iter()
                    .find(|w| w.workspace_id.0 == ws_id)
                    .ok_or_else(|| format!("No workspace found for {ws_id}"))?;
                Ok((ws.cwd.clone(), ws.title.clone(), ws.git_branch.clone(), ws_id, ws.worktree_path.is_some()))
            });
            match target {
                Err(error) => Err(error),
                // Setup scripts block until they finish, and one may call
                // `codemux` back. On an async worker that call could never be
                // answered: the blocked worker can leave nobody polling the
                // socket.
                Ok((cwd, title, branch, ws_id, expects_worktree)) => {
                    let app = app.clone();
                    tokio::task::spawn_blocking(move || {
                        let db: State<'_, crate::database::DatabaseStore> = app.state();
                        let port = crate::scripts::allocate_workspace_port(&ws_id);
                        let folder = std::path::Path::new(&cwd);
                        let paths = crate::config::workspace_config::LifecyclePaths::resolve_for_workspace(
                            folder, &db, &ws_id, expects_worktree,
                        )?;
                        let config = paths.automatic_config(&db);
                        crate::scripts::run_setup_pipeline(
                            crate::scripts::ScriptLocation::Checked(&paths), &title, &ws_id, &app, Some(&config),
                            branch.as_deref(), Some(port), &crate::workspace_service::Checkpoint::default(),
                        )?;
                        Ok::<_, String>(serde_json::json!({ "workspace_id": ws_id, "status": "complete" }))
                    })
                    .await
                    .unwrap_or_else(|error| Err(format!("rerun_setup task failed: {error}")))
                }
            }
        }
        // ── Automations ──
        //
        // Agent / MCP control surface. Each arm delegates to the shared
        // `commands::automations::*_impl` helpers so the validation and
        // `next_run_at` bookkeeping match the desktop command surface
        // exactly.
        "automation_list" => (|| -> Result<Value, String> {
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            serde_json::to_value(crate::commands::automations::list_automations_impl(&db))
                .map_err(|error| error.to_string())
        })(),
        "automation_get" => (|| -> Result<Value, String> {
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let id = request
                .params
                .get("id")
                .and_then(Value::as_i64)
                .ok_or("automation_get requires an integer `id`")?;
            let view = crate::commands::automations::get_automation_impl(&db, id)?;
            serde_json::to_value(view).map_err(|error| error.to_string())
        })(),
        "automation_create" => (|| -> Result<Value, String> {
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let input: crate::database::AutomationInput = serde_json::from_value(
                request.params.get("input").cloned().unwrap_or(Value::Null),
            )
            .map_err(|error| format!("Invalid automation input: {error}"))?;
            let view = crate::commands::automations::create_automation_impl(&db, input)?;
            crate::commands::automations::schedule_automations_sync(app.clone());
            serde_json::to_value(view).map_err(|error| error.to_string())
        })(),
        "automation_update" => (|| -> Result<Value, String> {
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let id = request
                .params
                .get("id")
                .and_then(Value::as_i64)
                .ok_or("automation_update requires an integer `id`")?;
            let input: crate::database::AutomationInput = serde_json::from_value(
                request.params.get("input").cloned().unwrap_or(Value::Null),
            )
            .map_err(|error| format!("Invalid automation input: {error}"))?;
            let view = crate::commands::automations::update_automation_impl(&db, id, input)?;
            crate::commands::automations::schedule_automations_sync(app.clone());
            serde_json::to_value(view).map_err(|error| error.to_string())
        })(),
        "automation_set_enabled" => (|| -> Result<Value, String> {
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let id = request
                .params
                .get("id")
                .and_then(Value::as_i64)
                .ok_or("automation_set_enabled requires an integer `id`")?;
            let enabled = request
                .params
                .get("enabled")
                .and_then(Value::as_bool)
                .ok_or("automation_set_enabled requires a boolean `enabled`")?;
            let view =
                crate::commands::automations::set_automation_enabled_impl(&db, id, enabled)?;
            crate::commands::automations::schedule_automations_sync(app.clone());
            serde_json::to_value(view).map_err(|error| error.to_string())
        })(),
        "automation_delete" => (|| -> Result<Value, String> {
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let id = request
                .params
                .get("id")
                .and_then(Value::as_i64)
                .ok_or("automation_delete requires an integer `id`")?;
            crate::commands::automations::delete_automation_impl(&db, id)?;
            crate::commands::automations::schedule_automations_sync(app.clone());
            Ok(serde_json::json!({ "deleted": id }))
        })(),
        "automation_runs" => (|| -> Result<Value, String> {
            let db: State<'_, crate::database::DatabaseStore> = app.state();
            let automation_id = request
                .params
                .get("automation_id")
                .and_then(Value::as_i64)
                .ok_or("automation_runs requires an integer `automation_id`")?;
            let limit = request
                .params
                .get("limit")
                .and_then(Value::as_u64)
                .map(|value| value as u32);
            let runs = crate::commands::automations::list_automation_runs_impl(
                &db,
                automation_id,
                limit,
            );
            serde_json::to_value(serde_json::json!({ "runs": runs }))
                .map_err(|error| error.to_string())
        })(),
        // ── Web remote access ──
        //
        // Mint a one-time web-remote pairing code from the terminal (the
        // `codemux remote pair` CLI, typically over SSH). The link goes back
        // to that caller only. It is Admin: agent processes are refused, and
        // with the owner lock on the caller must send the owner passphrase.
        // Reuses the exact token path + endpoint
        // enumeration the Settings pane uses (`web_remote::control_pair`).
        "web_remote_pair" => {
            let name = request
                .params
                .get("name")
                .and_then(Value::as_str)
                .map(str::trim)
                .filter(|s| !s.is_empty())
                .map(str::to_string);
            crate::web_remote::control_pair(app, name)
                .and_then(|res| serde_json::to_value(res).map_err(|error| error.to_string()))
        }
        // `codemux connect` against this running instance: one Admin request
        // that saves the account the CLI verified (bound to the session
        // revision it read first) and turns relay and remote access on. It
        // runs only after the request was authorized, so a refused `connect`
        // changes neither the saved session nor the remote settings.
        // `codemux connect off` for the managed service: this server, if it is
        // the very systemd run the caller named, saves relay and LAN off under
        // its own config lock, replies, and then stops itself through the
        // same graceful teardown as SIGTERM, exiting 0 (the unit's
        // `Restart=on-failure` does not restart it). Nothing stops it by unit
        // name, so a replacement run is never stopped on this approval.
        "web_remote_managed_shutdown" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)]
            struct Args { invocation_id: String }
            match serde_json::from_value::<Args>(request.params.clone()) {
                Err(error) => Err(error.to_string()),
                Ok(args) => match app.try_state::<crate::web_remote::serve::ServeShutdown>() {
                    None => Err(format!("invalid_target: {MANAGED_SHUTDOWN_OTHER_RUN}")),
                    // On the startup in-memory fallback the off save would
                    // not outlive the stop: the next run would read the old
                    // settings from disk. Refuse, and keep running.
                    Some(shutdown) => app.state::<crate::database::DatabaseStore>().require_persistent_storage().and_then(|()| accept_managed_shutdown(
                        std::env::var("INVOCATION_ID").ok().as_deref(),
                        &args.invocation_id,
                        // The off save also makes the settings final, in the
                        // same critical section: no change admitted earlier
                        // or later reaches the settings row after it.
                        || crate::web_remote::commit_final_live_config(app, |cfg| {
                            let relay_was_on = cfg.relay_mode_enabled;
                            crate::web_remote::connect::apply_managed_disconnect_request(cfg);
                            Ok((relay_was_on, true))
                        }),
                        || {
                            crate::web_remote::serve::ShutdownAdmission::close_now(app);
                            shutdown.request();
                        },
                    )),
                },
            }
        }
        "web_remote_connect" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)]
            struct Args {
                /// Only confirm that this caller may run `connect` here, and
                /// that this instance supports it; change nothing. The CLI
                /// asks this before it collects any credentials.
                #[serde(default)] check: bool,
                #[serde(default)] session: Value,
                #[serde(default)] scope: Option<String>,
                #[serde(default)] port: Option<u16>,
            }
            match serde_json::from_value::<Args>(request.params.clone()) {
                Err(error) => Err(error.to_string()),
                // A backend on the in-memory fallback could save neither the
                // account nor the settings, so it says so before the CLI
                // asks for a sign-in.
                Ok(args) if args.check => app
                    .state::<crate::database::DatabaseStore>()
                    .require_persistent_storage()
                    .map(|()| serde_json::json!({ "ready": true })),
                Ok(args) => async {
                    let prepared = crate::auth::cli_login::PreparedConnectSignIn::from_request(args.session)?;
                    // The account (at the revision read before verification)
                    // and the remote settings row are saved in one database
                    // transaction, after the stop check and only to the
                    // database file. A refusal (owner, stopping, no database
                    // file) or a failed transaction saves neither. Once that
                    // transaction commits, both stay saved: a later transport
                    // error, such as the LAN listener failing to bind, is
                    // reported but leaves the session and relay settings in
                    // place.
                    let db = app.state::<crate::database::DatabaseStore>().inner();
                    let (account, enabled, relay) = crate::web_remote::control_connect_with_account(app, args.scope, args.port, |key, value| {
                        crate::auth::cli_login::commit_connect_sign_in_with_setting(db, prepared, (key, value))
                            .map(|outcome| outcome.identity().to_string())
                    })
                    .await?;
                    Ok::<_, String>(serde_json::json!({
                        "account": account,
                        "enable": serde_json::to_value(enabled).map_err(|error| error.to_string())?,
                        // From this `connect`'s own relay transition; the CLI
                        // decides its message and exit status from it.
                        "relay_outcome": relay.as_str(),
                    }))
                }.await,
            }
        }
        // The optional owner lock (`codemux owner passphrase …`). Setting,
        // replacing or clearing it is Admin: with the lock on that needs the
        // current passphrase, and agent processes are always refused. Each
        // change applies only while the lock is still in the state the
        // request was authorized against (`grant`), checked and committed
        // under one guard.
        // Also says whether this caller may manage the lock, so the CLI asks
        // for no passphrase when the answer will be no. Only the caller's
        // own standing, nothing about others; no proof is checked.
        "owner_lock_status" => {
            let mut status = crate::owner_auth::server_status();
            status["caller"] = serde_json::json!(owner_lock_standing(caller));
            Ok(status)
        }
        "owner_lock_set" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)]
            struct Args { verifier: String, #[serde(default)] replace: bool }
            match serde_json::from_value::<Args>(request.params.clone()) {
                Ok(args) => tokio::task::spawn_blocking(move || crate::owner_auth::server_set(&args.verifier, args.replace, grant))
                    .await
                    .map_err(|error| error.to_string())
                    .and_then(|result| result),
                Err(error) => Err(error.to_string()),
            }
        }
        "owner_lock_clear" => tokio::task::spawn_blocking(move || crate::owner_auth::server_clear(grant))
            .await
            .map_err(|error| error.to_string())
            .and_then(|result| result),
        // Review and approve the MCP servers a project's own files define
        // (`codemux mcp-approve`). Paired devices cannot approve, so this is
        // how a headless `serve` host does.
        "mcp_project_approval" => {
            #[derive(Deserialize)] #[serde(deny_unknown_fields)]
            struct Args {
                path: String,
                #[serde(default)] fingerprint: Option<String>,
                #[serde(default)] revoke: Option<String>,
            }
            match serde_json::from_value::<Args>(request.params.clone()) {
                Ok(args) => crate::commands::mcp::project_approval(
                    app,
                    std::path::Path::new(&args.path),
                    args.fingerprint.as_deref(),
                    args.revoke.as_deref(),
                )
                .await,
                Err(error) => Err(error.to_string()),
            }
        }
        // The live remote-access status (`codemux connect status`): what is
        // actually bound and registered, not just what the config says.
        "web_remote_status" => {
            serde_json::to_value(crate::web_remote::web_remote_status(app.clone()))
                .map_err(|error| error.to_string())
        }
        // Enable web remote access through the owner gate, optionally
        // selecting the bind scope and port. Shares the exact bind/rollback
        // and state-emission paths the Settings pane uses.
        "web_remote_enable" => {
            let scope = request
                .params
                .get("scope")
                .and_then(Value::as_str)
                .map(str::to_string);
            let port = request
                .params
                .get("port")
                .and_then(Value::as_u64)
                .and_then(|p| u16::try_from(p).ok());
            // `codemux connect` before `web_remote_connect` sent
            // `keep_relay_only`, decided on the config
            // as it was before it turned relay mode on, so a relay-only setup
            // stays off the LAN. `codemux remote enable` omits it — that
            // command opens the listener.
            let keep_relay_only = request
                .params
                .get("keep_relay_only")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let result =
                crate::web_remote::control_enable_as_configured(app, scope, port, keep_relay_only)
                    .await;
            result.and_then(|res| serde_json::to_value(res).map_err(|error| error.to_string()))
        }
        // Turn the from-anywhere relay transport on/off in this running
        // instance (`codemux connect` / `codemux connect off` when a GUI or
        // `serve` already holds the control endpoint). The CLI cannot just
        // write the setting row in that case — the running instance owns the
        // in-memory config and re-persists it — so relay mode is flipped in
        // the live config, with the same switch rules as the Settings pane,
        // but saved with a checked write before it is made live: a failed
        // write is returned to the CLI. Returns the resulting status. The CLI reports the change as saved, so a backend on the
        // in-memory fallback refuses it (Settings itself still works there).
        "web_remote_set_relay" => match request.params.get("enabled").and_then(Value::as_bool) {
            None => Err("web_remote_set_relay requires a boolean `enabled`".to_string()),
            Some(enabled) => match app.state::<crate::database::DatabaseStore>().require_persistent_storage() {
                Err(error) => Err(error),
                // A relay-off succeeds only with its stop confirmed under
                // the relay transition lock; the CLI requires this field.
                Ok(()) => crate::web_remote::control_set_relay(app, enabled).await.and_then(|res| {
                    let mut reply = serde_json::to_value(res).map_err(|error| error.to_string())?;
                    if !enabled {
                        reply["relay_stop_confirmed"] = Value::Bool(true);
                    }
                    Ok(reply)
                }),
            },
        },
        // Reload the desktop window's page from the app process
        // (`codemux reload-ui`): recovery for a blank or frozen window that
        // cannot take keyboard input. Only the webview reloads; the backend,
        // terminals, and agents keep running.
        "reload_ui" => (|| -> Result<Value, String> {
            crate::ensure_gui_mode(app)?;
            let window = app
                .get_webview_window("main")
                .ok_or_else(|| "The Codemux window is not open".to_string())?;
            crate::webview_recovery::request_reload(
                &window,
                crate::webview_recovery::Trigger::ControlCommand,
            )?;
            Ok(serde_json::json!({ "requested": true }))
        })(),
        // Disable web remote access from the terminal (`codemux remote disable`).
        "web_remote_disable" => crate::web_remote::control_disable(app)
            .and_then(|res| serde_json::to_value(res).map_err(|error| error.to_string())),
        _ => Err(format!("Unknown control command: {}", request.command)),
    };

    control_response(result)
}

/// Filter `ports` to entries whose `workspace_id` matches `workspace_filter`.
/// `None` returns every detected port. Pulled out as a free function so the
/// `port_list` socket-command logic can be exercised in unit tests without
/// having to stand up an `AppStateStore` + Tauri runtime.
///
/// The vexis-agent integration calls this through the `port_list` MCP tool
/// — see `mcp_server.rs::handle_tool_call` — and relies on the filter
/// semantics being strict: a port without a `workspace_id` MUST NOT match
/// any workspace filter, even an empty-string filter.
fn filter_ports_by_workspace<'a>(
    ports: &'a [crate::state::PortInfoSnapshot],
    workspace_filter: Option<&str>,
) -> Vec<&'a crate::state::PortInfoSnapshot> {
    ports
        .iter()
        .filter(|p| match workspace_filter {
            Some(filter) => p.workspace_id.as_deref() == Some(filter),
            None => true,
        })
        .collect()
}

/// Decide whether `browser_automation` should auto-create (or reconnect) a
/// split browser pane for the agent's browser session.
///
/// Extracted as a small pure function so the GUI-mode background-browsing gate
/// is unit-testable without standing up `AppStateStore`/`ObservabilityStore`.
/// `surfaced` and `user_dismissed` mirror the existing pre-GUI-mode
/// rule; `gui_background_mode` is `true` when the Agent Chat GUI beta is on
/// for a workspace, in which case the session must stay detached even though
/// it would otherwise qualify for a new pane.
///
/// `surfaced` is `AgentBrowserSession::is_surfaced()`, not `pane_id.is_some()`:
/// a session docked in the right-panel deck is already on screen, so
/// splitting a second surface into the pane tree for it would show the user
/// the same Chromium twice.
fn should_create_browser_pane(
    surfaced: bool,
    user_dismissed: bool,
    gui_background_mode: bool,
) -> bool {
    !surfaced && !user_dismissed && !gui_background_mode
}

/// Pane-creation decision for the **legacy no-workspace-context fallback**
/// in the `browser_automation` handler.
///
/// Unlike [`should_create_browser_pane`], the Agent Chat GUI beta
/// (`agent_chat_enabled`) is accepted but deliberately **ignored**: with no
/// resolved `workspace_id` there is no `AgentBrowserSession` to mark
/// active, so GUI-mode background browsing cannot be represented — the
/// inline chip, context-bar indicator, and peek overlay all key off a
/// workspace's `agent_browser_sessions` entry and would never surface this
/// browser. Suppressing the pane here would leave the browser running
/// completely invisibly (no pane, no chip, no way to view or promote), so
/// the visible pane stays the behavior in both modes. The parameter exists
/// (rather than not being taken at all) so this invariant is explicit and
/// regression-tested.
fn should_create_legacy_browser_pane(
    browser_sessions_empty: bool,
    _agent_chat_enabled_ignored: bool,
) -> bool {
    browser_sessions_empty
}

/// Pick the workspace a `browser_automation` call acts on. Returns
/// `(workspace_id, cwd_resolved)`; an empty id means "legacy global path"
/// (whatever workspace the user is viewing).
///
/// A caller-supplied id only counts when it names a workspace in the
/// snapshot. The shared `codemux mcp` child forwards whatever `_meta` tag
/// or env var it was handed, so an id from a session whose workspace has
/// since closed would otherwise reach `resolve_agent_browser_session` and
/// mint a phantom `ws-<id>` session that no pane can show. An unknown or
/// empty id falls through to the Layer B `cwd` hint: when the caller's
/// `CODEMUX_WORKSPACE_ID` env was never injected (the agent-chat sidecar's
/// Bash subprocesses, OpenCode's shared server, etc.) the owning workspace
/// is resolved by path so the pane lands in the *agent's* workspace.
fn resolve_browser_workspace_id(
    workspaces: &[crate::state::WorkspaceSnapshot],
    requested: &str,
    cwd: &str,
) -> (String, bool) {
    if !requested.is_empty() && workspaces.iter().any(|ws| ws.workspace_id.0 == requested) {
        return (requested.to_string(), false);
    }
    match resolve_workspace_id_by_cwd(workspaces, cwd) {
        Some(resolved) => (resolved, true),
        None => (String::new(), false),
    }
}

/// Resolve which workspace owns a given `cwd`, for browser routing when the
/// caller sent an empty `workspace_id` (agent-chat Bash subprocesses,
/// OpenCode's shared server, or any MCP/CLI caller whose
/// `CODEMUX_WORKSPACE_ID` env is missing). Without this, such a caller
/// takes the "Legacy global path" in the `browser_automation` handler and
/// its browser pane lands on whatever workspace the *user* is viewing.
///
/// Matching is purely lexical — we deliberately do NOT `fs::canonicalize`,
/// both because it would hit the filesystem on the control-socket hot path
/// and because the unit tests use paths that don't exist on disk. Each
/// workspace contributes two candidate roots: its `cwd` and its
/// `worktree_path` (when set). A root matches when `cwd` equals it exactly
/// or is a subdirectory of it at a path-component boundary — so
/// `"/a/b"` matches cwd `"/a/b/src"` but NOT `"/a/bc"`. Trailing slashes on
/// either side are ignored. The workspace with the *longest* matching root
/// wins, so a nested worktree checked out under another workspace resolves
/// to the deepest (most specific) match. Returns `None` when `cwd` is empty
/// or nothing matches, in which case the handler keeps today's legacy path.
fn resolve_workspace_id_by_cwd(
    workspaces: &[crate::state::WorkspaceSnapshot],
    cwd: &str,
) -> Option<String> {
    let cwd_n = cwd.trim_end_matches('/');
    if cwd_n.is_empty() {
        return None;
    }

    let mut best: Option<(usize, &str)> = None;
    for ws in workspaces {
        let candidate_roots = std::iter::once(ws.cwd.as_str())
            .chain(ws.worktree_path.as_deref());
        for root in candidate_roots {
            let root_n = root.trim_end_matches('/');
            if root_n.is_empty() {
                continue;
            }
            if cwd_is_within(cwd_n, root_n) {
                let root_len = root_n.len();
                // Strict `>` so, on a length tie, the first workspace in the
                // snapshot order wins deterministically.
                if best.map_or(true, |(best_len, _)| root_len > best_len) {
                    best = Some((root_len, ws.workspace_id.0.as_str()));
                }
            }
        }
    }

    best.map(|(_, id)| id.to_string())
}

/// True when `cwd` is `root` itself or a subdirectory of `root`, comparing
/// at path-component boundaries so `"/a/bc"` is not considered within
/// `"/a/b"`. Both inputs are expected to be already trailing-slash-trimmed.
fn cwd_is_within(cwd: &str, root: &str) -> bool {
    if cwd == root {
        return true;
    }
    // A strict subdirectory: `cwd` must start with `root` followed by a
    // path separator, otherwise `"/a/b"` would spuriously match `"/a/bc"`.
    // Both separators are accepted so Windows callers (whose
    // `std::env::current_dir()` yields backslash paths) still match.
    cwd.strip_prefix(root)
        .is_some_and(|rest| rest.starts_with('/') || rest.starts_with('\\'))
}

/// Resolve the repo path for control socket commands.
/// Checks `repo_path` param first, then falls back to active workspace's project_root/cwd.
fn resolve_control_repo_path<R: Runtime>(
    _app: &AppHandle<R>,
    state: &State<'_, AppStateStore>,
    params: &Value,
) -> String {
    if let Some(path) = params.get("repo_path").and_then(Value::as_str) {
        return path.to_string();
    }
    if let Some((ws_id, _)) = state.active_workspace_cwd() {
        let snap = state.snapshot();
        if let Some(ws) = snap.workspaces.iter().find(|w| w.workspace_id.0 == ws_id) {
            return ws.project_root.clone().unwrap_or_else(|| ws.cwd.clone());
        }
    }
    ".".to_string()
}

// ---------------------------------------------------------------------------
// Control and transport tests
//
// The Windows external-peer test crosses a real named pipe from a separate
// process into request dispatch with a mock AppHandle.
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;
    use crate::state::PortInfoSnapshot;

    #[tokio::test]
    async fn native_thread_discovery_dispatches_through_the_shared_facade() {
        use tauri::Manager;
        let app = tauri::test::mock_app();
        let state = AppStateStore::default();
        let root = tempfile::tempdir().unwrap();
        let workspace = state.create_empty_workspace_at_path(root.path().to_path_buf()).0;
        app.manage(state);
        app.manage(crate::database::DatabaseStore::new_in_memory());
        let response = dispatch_request(app.handle(),ControlRequest {
            command: "thread_list".into(), params:serde_json::json!({"workspace_id":workspace}),
        }).await;
        assert!(response.ok,"{:?}",response.error);
        assert_eq!(response.data.unwrap()["threads"].as_array().unwrap().len(),0);
    }

    #[tokio::test]
    async fn native_connector_administration_is_reachable_without_enabling_the_listener() {
        use tauri::Manager;
        let app = tauri::test::mock_app();
        app.manage(crate::database::DatabaseStore::new_in_memory());
        app.manage(crate::web_remote::WebRemoteState::default());
        app.manage(crate::mcp_connector::McpConnectorState::default());
        let response = dispatch_request(app.handle(),ControlRequest {
            command:"agent_connector_status".into(),params:serde_json::json!({}),
        }).await;
        assert!(response.ok,"{:?}",response.error);
        let status = response.data.unwrap();
        let fields: std::collections::BTreeSet<_> = status.as_object().unwrap().keys().map(String::as_str).collect();
        // `revokedGrants` appears only in set_config replies.
        assert_eq!(fields, ["bindError","clients","enabled","listenerRunning","localCommand","localExecutable","localUrl","mcpUrl","pending","port","publicOrigin"].into());
        assert_eq!(status["enabled"],false);
        assert_eq!(status["listenerRunning"],false);
    }

    /// The CLI's `connector enable --port`, `issue` and `revoke --all` reach
    /// the connector through these arms, with exactly the fields they send.
    #[tokio::test]
    async fn connector_port_tokens_and_revoke_all_are_socket_commands() {
        use tauri::Manager;
        let app = tauri::test::mock_app();
        app.manage(crate::database::DatabaseStore::new_in_memory());
        app.manage(crate::web_remote::WebRemoteState::default());
        app.manage(crate::mcp_connector::McpConnectorState::default());
        let call = |command: &str, params: Value| dispatch_request(app.handle(), request(command, params));
        let port = std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port();

        let enabled = call("agent_connector_set_config", serde_json::json!({"enabled":true,"public_origin":null,"port":port})).await;
        assert!(enabled.ok, "{:?}", enabled.error);
        let enabled = enabled.data.unwrap();
        assert_eq!((enabled["port"].clone(), enabled["listenerRunning"].clone()), (serde_json::json!(port), serde_json::json!(true)), "{enabled}");
        // Callers that predate `port` keep the configured one.
        let kept = call("agent_connector_set_config", serde_json::json!({"enabled":true,"public_origin":null})).await;
        assert_eq!(kept.data.unwrap()["port"], port);

        let issued = call("agent_connector_issue", serde_json::json!({"label":"socket-bot","access":"supervised","expires_in_hours":2})).await;
        assert!(issued.ok, "{:?}", issued.error);
        let issued = issued.data.unwrap();
        assert!(issued["token"].as_str().unwrap().starts_with(crate::mcp_connector::oauth::ACCESS_PREFIX), "{issued}");
        assert_eq!((issued["label"].clone(), issued["access"].clone()), (serde_json::json!("socket-bot"), serde_json::json!("supervised")));
        assert_eq!(issued["localUrl"], format!("http://127.0.0.1:{port}/mcp"));
        let default_expiry = call("agent_connector_issue", serde_json::json!({"label":"other-bot","access":"read_only"})).await;
        assert!(default_expiry.ok, "expires_in_hours is optional: {:?}", default_expiry.error);
        for (command, params) in [
            ("agent_connector_issue", serde_json::json!({"label":"x","access":"supervised","scope":"all"})),
            ("agent_connector_revoke_all", serde_json::json!({"client_id":"x"})),
            ("agent_connector_set_config", serde_json::json!({"enabled":true,"listen":"0.0.0.0"})),
        ] {
            let refused = call(command, params).await;
            assert!(!refused.ok && refused.error.as_deref().is_some_and(|e| e.contains("unknown field")), "{command}: {:?}", refused.error);
        }
        let status = call("agent_connector_status", serde_json::json!({})).await.data.unwrap();
        assert_eq!(status["clients"].as_array().unwrap().len(), 2, "{status}");

        let revoked = call("agent_connector_revoke_all", serde_json::json!({})).await;
        assert!(revoked.ok, "{:?}", revoked.error);
        let status = call("agent_connector_status", serde_json::json!({})).await.data.unwrap();
        assert_eq!(status["clients"], serde_json::json!([]));
        assert_eq!(status["enabled"], true, "revoke all keeps the connector on");
        let disabled = call("agent_connector_set_config", serde_json::json!({"enabled":false,"public_origin":null})).await;
        assert_eq!(disabled.data.unwrap()["listenerRunning"], false);
    }

    fn request(command: &str, params: Value) -> ControlRequest {
        ControlRequest { command: command.into(), params }
    }

    fn local(name: Option<&str>, access: crate::agent_control::ControlAccess) -> SocketCaller {
        let name = name.and_then(crate::agent_control::ClientName::parse);
        SocketCaller::Local(crate::agent_control::ControlCaller::local(name.as_ref(), access))
    }

    /// A process in a registered agent's tree.
    fn agent(access: crate::agent_control::ControlAccess) -> SocketCaller {
        SocketCaller::Agent { kind: "test".into(), access, machine: false }
    }

    /// This app's `codemux-self` relay.
    fn relay(access: crate::agent_control::ControlAccess) -> SocketCaller {
        SocketCaller::Agent { kind: "codemux-self".into(), access, machine: true }
    }

    fn refused_with(response: &ControlResponse, code: &str) -> bool {
        !response.ok && response.error.as_deref().is_some_and(|error| error.starts_with(&format!("{code}: ")))
    }

    #[test]
    fn a_managed_stop_is_agreed_to_only_after_its_settings_are_saved() {
        let stopped = std::cell::Cell::new(false);
        let failed = accept_managed_shutdown(Some("run-a"), "run-a", || Err("disk full".into()), || stopped.set(true));
        assert!(failed.unwrap_err().contains("disk full"));
        assert!(!stopped.get(), "no stop on an unsaved change");
        for own in [None, Some(""), Some("run-b")] {
            let other = accept_managed_shutdown(own, "run-a", || panic!("nothing is saved for another run"), || stopped.set(true));
            assert!(other.unwrap_err().contains(MANAGED_SHUTDOWN_OTHER_RUN), "{own:?}");
        }
        assert!(!stopped.get());
        let accepted = accept_managed_shutdown(Some("run-a"), "run-a", || Ok(true), || stopped.set(true)).unwrap();
        assert_eq!(accepted, serde_json::json!({"stopping": true, "relay_was_on": true}));
        assert!(stopped.get());
    }

    /// An app whose remote-access settings were made final by an accepted
    /// `connect off`.
    fn stopped_app() -> tauri::App<tauri::test::MockRuntime> {
        let app = operation_app();
        app.manage(crate::web_remote::WebRemoteState::default());
        crate::web_remote::commit_final_live_config(app.handle(), |cfg| {
            crate::web_remote::connect::apply_managed_disconnect_request(cfg);
            Ok(((), true))
        })
        .unwrap();
        app
    }

    #[tokio::test]
    async fn a_relay_change_that_reaches_its_mutation_after_the_stop_is_refused() {
        // Admitted before the stop; its change arrives after the off save.
        let app = stopped_app();
        let relay = crate::web_remote::control_set_relay(app.handle(), true).await;
        assert_eq!(relay.unwrap_err(), crate::web_remote::STOPPING);
        let enable = crate::web_remote::control_enable_as_configured(app.handle(), None, None, false).await;
        assert_eq!(enable.unwrap_err(), crate::web_remote::STOPPING);
        let status = crate::web_remote::web_remote_status(app.handle().clone());
        assert!(!status.relay_mode_enabled && !status.relay_running && !status.running, "nothing started");
    }

    #[tokio::test]
    async fn a_connect_refused_because_the_service_is_stopping_saves_neither_account_nor_settings() {
        let app = stopped_app();
        let db = app.state::<crate::database::DatabaseStore>();
        let session = serde_json::json!({
            "revision": db.auth_session_revision().unwrap(),
            "token": "after-the-stop",
            "expires_at": "2099-01-01T00:00:00Z",
            "user": {"id": "u1", "email": "late@example.com", "name": null, "image": null},
        });
        let reply = dispatch_request(app.handle(), request("web_remote_connect", serde_json::json!({"session": session}))).await;
        assert_eq!(reply.error.as_deref(), Some(crate::web_remote::STOPPING), "{:?}", reply.data);
        assert!(crate::auth::load_token(&db).is_none(), "the account was not saved");
        let saved = crate::web_remote::load_config_from_db(&db);
        assert!(!saved.relay_mode_enabled && !saved.lan_enabled, "the remote settings stay off");
    }

    #[test]
    fn locked_peers_are_asked_for_proof_for_nested_registry_writes() {
        let locked = SocketCaller::OwnerLocked;
        // A registry tool's own class must be consulted even though the
        // outer `tool_call` command is classified as a read.
        for (name, _, _) in crate::agent_control::registry::outside_tool_index() {
            let nested = request("tool_call", serde_json::json!({"name":name}));
            let writes = crate::agent_control::registry::lookup(name)
                .is_some_and(|(_, spec)| spec.access() != crate::agent_control::Access::Read);
            let refused = locked_nested_write(&locked, &nested);
            assert_eq!(refused.is_some(), writes, "{name}");
            if let Some(refused) = refused {
                assert_eq!(refused.code, crate::agent_control::ErrorCode::OwnerProofRequired, "{name}");
            }
        }
        assert!(locked_nested_write(&locked, &request("tool_call", serde_json::json!({
            "name": "worktree_create", "arguments": {"agent_preset_id": "p"}
        }))).is_some());
        assert!(locked_nested_write(&locked, &request("tool_call", serde_json::json!({"name":"thread_list"}))).is_none());
        // Top-level commands are gated by `SocketCaller::permits`.
        assert!(locked_nested_write(&locked, &request("notify", serde_json::json!({"message":"hi"}))).is_none());
        // Callers that are not waiting on a passphrase reach the registry gate.
        for caller in [SocketCaller::Unverified, SocketCaller::owner(), agent(crate::agent_control::ControlAccess::FullAccess)] {
            assert!(locked_nested_write(&caller, &request("tool_call", serde_json::json!({"name":"workspace_create"}))).is_none());
        }
    }

    #[tokio::test]
    async fn owner_lock_status_reports_only_the_callers_standing() {
        let app = operation_app();
        let standing = |caller: SocketCaller| {
            let app = app.handle().clone();
            async move { dispatch_request_as(&app, &caller, request("owner_lock_status", serde_json::json!({}))).await }
        };
        for (caller, expected) in [
            (SocketCaller::owner(), "owner"),
            (SocketCaller::OwnerLocked, "needs_passphrase"),
            (SocketCaller::Unverified, "refused"),
            (agent(crate::agent_control::ControlAccess::FullAccess), "refused"),
            (local(Some("reader"), crate::agent_control::ControlAccess::ReadOnly), "refused"),
        ] {
            let reply = standing(caller).await;
            let data = reply.data.expect("a read every caller may make");
            assert_eq!(data["caller"], expected, "{data}");
            let keys: Vec<&String> = data.as_object().unwrap().keys().collect();
            assert!(keys.iter().all(|key| ["enabled", "damaged", "caller"].contains(&key.as_str())), "{data}");
        }
    }

    #[tokio::test]
    async fn web_remote_connect_check_changes_nothing_and_takes_no_client_lan_flag() {
        let app = operation_app();
        app.manage(crate::web_remote::WebRemoteState::default());
        let check = dispatch_request(app.handle(), request("web_remote_connect", serde_json::json!({"check": true}))).await;
        assert_eq!(check.data, Some(serde_json::json!({"ready": true})), "{:?}", check.error);
        assert!(!crate::web_remote::config_snapshot(app.handle()).relay_mode_enabled, "a check turns nothing on");
        let flagged = dispatch_request(app.handle(), request("web_remote_connect", serde_json::json!({"keep_relay_only": true}))).await;
        assert!(flagged.error.as_deref().is_some_and(|error| error.contains("unknown field")), "{:?}", flagged.error);
        // Refused callers never reach the handler, check or not.
        for caller in [SocketCaller::OwnerLocked, SocketCaller::Unverified, agent(crate::agent_control::ControlAccess::FullAccess)] {
            let refused = dispatch_request_as(app.handle(), &caller, request("web_remote_connect", serde_json::json!({"check": true}))).await;
            assert!(!refused.ok, "{caller:?}");
        }
    }

    #[test]
    fn owner_proof_is_optional_on_the_wire_and_never_debug_printed() {
        let bare: ControlEnvelope = serde_json::from_str(r#"{"command":"status","params":{}}"#).unwrap();
        assert!(bare.owner_proof.is_none());
        let line = serde_json::to_string(&bare).unwrap();
        assert!(!line.contains("owner_proof"), "absent proofs are not sent: {line}");
        let proven: ControlEnvelope =
            serde_json::from_str(r#"{"command":"notify","params":{},"owner_proof":"correct horse battery"}"#).unwrap();
        assert!(proven.owner_proof.is_some());
        assert!(!format!("{proven:?}").contains("correct horse"), "the passphrase never reaches a log line");
    }

    #[tokio::test]
    async fn agent_processes_are_refused_connector_administration() {
        let app = tauri::test::mock_app();
        app.manage(crate::database::DatabaseStore::new_in_memory());
        app.manage(crate::web_remote::WebRemoteState::default());
        app.manage(crate::mcp_connector::McpConnectorState::default());
        let full = agent(crate::agent_control::ControlAccess::FullAccess);
        let before = dispatch_request(app.handle(), request("agent_connector_status", serde_json::json!({}))).await;
        assert!(before.ok, "{:?}", before.error);
        for (command, params) in [
            ("agent_connector_approve", serde_json::json!({"request_id":"x","access":"full_access"})),
            ("agent_connector_status", serde_json::json!({})),
            ("agent_connector_set_config", serde_json::json!({"enabled":true,"port":4399})),
            ("agent_connector_deny", serde_json::json!({"request_id":"x"})),
            ("agent_connector_revoke", serde_json::json!({"client_id":"x"})),
            ("agent_connector_issue", serde_json::json!({"label":"agent-made","access":"full_access"})),
            ("agent_connector_revoke_all", serde_json::json!({})),
        ] {
            let response = dispatch_request_as(app.handle(), &full, request(command, params)).await;
            assert!(refused_with(&response, "admin_refused"), "{command}: {:?}", response.error);
        }
        let after = dispatch_request(app.handle(), request("agent_connector_status", serde_json::json!({}))).await;
        assert_eq!(after.data, before.data, "the refused calls changed nothing");
        assert_eq!(after.data.unwrap()["enabled"], false);
    }

    #[tokio::test]
    async fn agent_processes_are_refused_remote_access_and_automation_writes() {
        let app = tauri::test::mock_app();
        app.manage(crate::database::DatabaseStore::new_in_memory());
        let full = agent(crate::agent_control::ControlAccess::FullAccess);
        let input = serde_json::json!({"name":"n","prompt":"p","agent":"claude","schedule":"0 * * * *"});
        for (command, params) in [
            ("web_remote_enable", serde_json::json!({"scope":"all"})),
            ("web_remote_pair", serde_json::json!({"name":"phone"})),
            ("web_remote_set_relay", serde_json::json!({"enabled":true})),
            ("web_remote_disable", serde_json::json!({})),
            ("automation_create", serde_json::json!({"input": input})),
            ("automation_update", serde_json::json!({"id":1,"input": input})),
            ("automation_set_enabled", serde_json::json!({"id":1,"enabled":true})),
            ("automation_delete", serde_json::json!({"id":1})),
            ("write_terminal", serde_json::json!({"data":"codemux json agent_connector_approve
"})),
            ("apply_preset", serde_json::json!({"workspace_id":"w","preset_id":"p"})),
            ("create_worktree_workspace", serde_json::json!({"repo_path":"/r","branch":"b","agent_preset_id":"p","initial_prompt":"go"})),
            ("delegation_respond", serde_json::json!({})),
            ("no_such_command", serde_json::json!({})),
        ] {
            let response = dispatch_request_as(app.handle(), &full, request(command, params)).await;
            assert!(refused_with(&response, "admin_refused"), "{command}: {:?}", response.error);
        }
        let listed = dispatch_request_as(app.handle(), &full, request("automation_list", serde_json::json!({}))).await;
        assert!(listed.ok, "agents keep reading automations: {:?}", listed.error);
        assert_eq!(listed.data.unwrap(), serde_json::json!([]), "no automation was created");
    }

    #[tokio::test]
    async fn agent_processes_keep_workspace_and_browser_commands() {
        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        let full = agent(crate::agent_control::ControlAccess::FullAccess);
        for command in ["status", "get_app_state"] {
            let response = dispatch_request_as(app.handle(), &full, request(command, serde_json::json!({}))).await;
            assert!(response.ok, "{command}: {:?}", response.error);
        }
        let notify = dispatch_request_as(app.handle(), &full, request("notify", serde_json::json!({"message":"hi"}))).await;
        assert!(notify.ok, "{:?}", notify.error);
        assert_eq!(app.state::<AppStateStore>().snapshot().notifications.len(), 1);
        // `codemux browser` from an agent's shell: every action passes the
        // gate (the handler itself needs a live browser).
        for action in [serde_json::json!({"kind":"open","url":"about:blank"}), serde_json::json!({"kind":"snapshot"}),
            serde_json::json!({"kind":"click_os"}), serde_json::json!({"kind":"eval","script":"1"})] {
            let required = crate::control_identity::command_access("browser_automation", &serde_json::json!({"action": action}));
            assert!(full.permits("browser_automation", required).is_ok(), "{action}");
        }
    }

    #[tokio::test]
    async fn machine_class_commands_need_the_relay_not_an_agent_tree() {
        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        app.manage(crate::database::DatabaseStore::new_in_memory());
        let full = relay(crate::agent_control::ControlAccess::FullAccess);
        let tree = agent(crate::agent_control::ControlAccess::FullAccess);
        // The gate lets the relay through; the handler then fails on the
        // unknown workspace without side effects.
        let rerun = dispatch_request_as(app.handle(), &full, request("rerun_setup", serde_json::json!({"workspace_id":"missing"}))).await;
        assert_eq!(rerun.error.as_deref(), Some("No workspace found for missing"));
        // An agent tree is refused before the handler, whatever access it asked for.
        let rerun = dispatch_request_as(app.handle(), &tree, request("rerun_setup", serde_json::json!({"workspace_id":"missing"}))).await;
        assert!(refused_with(&rerun, "access_denied"), "{:?}", rerun.error);
        for (command, params) in [
            ("create_workspace", serde_json::json!({"path":"/tmp/project"})),
            ("create_worktree_workspace", serde_json::json!({"repo_path":"/r","branch":"b"})),
            // A prompt without a preset is dropped: nothing launches.
            ("create_worktree_workspace", serde_json::json!({"repo_path":"/r","branch":"b","initial_prompt":"go"})),
            ("close_workspace", serde_json::json!({"workspace_id":"w","delete_worktree":true})),
            ("close_workspace", serde_json::json!({"workspace_id":"w"})),
            ("archive_workspace", serde_json::json!({"workspace_id":"w"})),
            ("unarchive_workspace", serde_json::json!({})),
        ] {
            let required = crate::control_identity::command_access(command, &params);
            assert_eq!(required, crate::agent_control::Access::Machine, "{command}");
            assert!(full.permits(command, required).is_ok(), "{command}");
            assert_eq!(tree.permits(command, required).unwrap_err().code, crate::agent_control::ErrorCode::AccessDenied, "{command}");
        }
        let automation = dispatch_request_as(app.handle(), &full, request("automation_create", serde_json::json!({}))).await;
        assert!(refused_with(&automation, "admin_refused"), "{:?}", automation.error);
        let supervised = relay(crate::agent_control::ControlAccess::Supervised);
        let create = dispatch_request_as(app.handle(), &supervised, request("create_workspace", serde_json::json!({"path":"relative/dir"}))).await;
        assert!(refused_with(&create, "access_denied"), "{:?}", create.error);
    }

    /// Closing and archiving run the worktree's teardown scripts even when
    /// the worktree stays, so a supervised caller is refused both before
    /// anything closes.
    #[tokio::test]
    async fn supervised_callers_cannot_close_or_archive() {
        use crate::agent_control::ControlAccess::Supervised;
        let app = tauri::test::mock_app();
        let state = AppStateStore::default();
        let root = tempfile::tempdir().unwrap();
        let workspace = state.create_empty_workspace_at_path(root.path().to_path_buf()).0;
        app.manage(state);
        app.manage(crate::database::DatabaseStore::new_in_memory());
        for caller in [local(Some("hermes"), Supervised), agent(Supervised), relay(Supervised)] {
            for command in ["close_workspace", "archive_workspace"] {
                let params = serde_json::json!({"workspace_id": workspace});
                let response = dispatch_request_as(app.handle(), &caller, request(command, params)).await;
                assert!(refused_with(&response, "access_denied"), "{caller:?} {command}: {:?}", response.error);
            }
        }
        let snapshot = app.state::<AppStateStore>().snapshot();
        assert!(snapshot.workspaces.iter().any(|ws| ws.workspace_id.0 == workspace), "the workspace stays open");
        assert!(snapshot.archived_workspaces.is_empty(), "nothing was archived");
    }

    #[tokio::test]
    async fn agent_without_chat_cannot_use_registry_tools() {
        let app = tauri::test::mock_app();
        let state = AppStateStore::default();
        let root = tempfile::tempdir().unwrap();
        let workspace = state.create_empty_workspace_at_path(root.path().to_path_buf()).0;
        app.manage(state);
        app.manage(crate::database::DatabaseStore::new_in_memory());
        let full = agent(crate::agent_control::ControlAccess::FullAccess);
        for (tool, params) in [
            ("thread_list", serde_json::json!({"workspace_id": workspace})),
            ("thread_launch", serde_json::json!({"workspace_id": workspace, "client_request_id":"k", "provider":"claude", "message":"hi"})),
            ("tool_call", serde_json::json!({"name":"thread_list", "arguments":{"workspace_id": workspace}})),
            ("tools_list", serde_json::json!({})),
        ] {
            let response = dispatch_request_as(app.handle(), &full, request(tool, params)).await;
            assert!(refused_with(&response, "agent_identity_required"), "{tool}: {:?}", response.error);
        }
        let owner = dispatch_request(app.handle(), request("thread_list", serde_json::json!({"workspace_id": workspace}))).await;
        assert!(owner.ok, "{:?}", owner.error);
    }

    fn operation_app() -> tauri::App<tauri::test::MockRuntime> {
        // A database file, as a backend that opened its database has. The
        // directory outlives the test process's use of it.
        let dir = tempfile::tempdir().unwrap().keep();
        operation_app_with(crate::database::init_test_file_database(&dir.join("codemux.db")))
    }

    fn operation_app_with(db: crate::database::DatabaseStore) -> tauri::App<tauri::test::MockRuntime> {
        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        app.manage(db);
        app.manage(crate::agent_control::NativeControlState::default());
        app
    }

    /// The backend fell back to an in-memory database at startup while the
    /// database file stays readable to the CLI. Nothing the CLI reports as
    /// saved is acknowledged: `connect` (its check, a new sign-in and the
    /// settings-only save of an already signed-in machine), the managed
    /// `connect off` stop and the live relay-off all refuse, and change
    /// nothing in the file or in the running instance.
    #[tokio::test]
    async fn a_backend_without_its_database_file_acknowledges_no_saved_change() {
        let dir = tempfile::tempdir().unwrap();
        let file = crate::database::init_test_file_database(&dir.path().join("codemux.db"));
        let app = operation_app_with(crate::database::DatabaseStore::new_in_memory());
        app.manage(crate::web_remote::WebRemoteState::default());
        app.manage(crate::web_remote::serve::ServeShutdown::default());
        let not_durable = Some(crate::database::NOT_DURABLE);
        let session = |revision: i64| serde_json::json!({
            "revision": revision,
            "token": "not-saved",
            "expires_at": "2099-01-01T00:00:00Z",
            "user": {"id": "u1", "email": "owner@example.com", "name": null, "image": null},
        });
        let db = app.state::<crate::database::DatabaseStore>();

        let check = dispatch_request(app.handle(), request("web_remote_connect", serde_json::json!({"check": true}))).await;
        assert_eq!(check.error.as_deref(), not_durable, "{:?}", check.data);
        let sign_in = request("web_remote_connect", serde_json::json!({"session": session(db.auth_session_revision().unwrap())}));
        let connected = dispatch_request(app.handle(), sign_in).await;
        assert_eq!(connected.error.as_deref(), not_durable, "{:?}", connected.data);
        assert!(crate::auth::load_token(&db).is_none(), "no session, even in memory");

        // Already signed in: only the settings row would be written.
        crate::auth::save_token(&db, "in-memory", "2099-01-01T00:00:00Z").unwrap();
        assert!(matches!(crate::auth::cli_login::auth_status(&db), crate::auth::cli_login::AuthStatusReport::SignedIn { .. }));
        let settings_only = request("web_remote_connect", serde_json::json!({"session": session(db.auth_session_revision().unwrap())}));
        let connected = dispatch_request(app.handle(), settings_only).await;
        assert_eq!(connected.error.as_deref(), not_durable, "{:?}", connected.data);

        let shutdown = request("web_remote_managed_shutdown", serde_json::json!({"invocation_id": "any-run"}));
        let stop = dispatch_request(app.handle(), shutdown).await;
        assert_eq!(stop.error.as_deref(), not_durable, "{:?}", stop.data);
        assert!(!app.state::<crate::web_remote::serve::ServeShutdown>().was_requested(), "the service keeps running");
        let relay_off = dispatch_request(app.handle(), request("web_remote_set_relay", serde_json::json!({"enabled": false}))).await;
        assert_eq!(relay_off.error.as_deref(), not_durable, "{:?}", relay_off.data);

        let live = crate::web_remote::config_snapshot(app.handle());
        assert!(!live.relay_mode_enabled && !live.enabled, "the running instance changed nothing: {live:?}");
        assert!(db.get_setting("web_remote.config").is_none(), "nothing saved, even in memory");
        assert!(file.get_setting("web_remote.config").is_none(), "the file was not written");
        assert!(crate::auth::load_token(&file).is_none(), "no session in the file");
    }

    /// A Settings relay-off saved the switch but has not stopped the relay
    /// yet (its reconcile is still on LAN work). A live `connect off` then
    /// changes no switch, but still stops the relay, and its reply, which the
    /// CLI requires, confirms the relay is down.
    #[tokio::test]
    async fn a_live_relay_off_stops_a_relay_still_running_under_a_saved_off_switch() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::database::init_test_file_database(&dir.path().join("codemux.db"));
        crate::web_remote::update_config_headless(&db, |cfg| {
            cfg.enabled = true;
            cfg.lan_enabled = false;
            cfg.relay_mode_enabled = false;
            Ok(())
        })
        .unwrap();
        let app = operation_app_with(db);
        app.manage(crate::web_remote::WebRemoteState::default());
        let shared = app.state::<crate::web_remote::WebRemoteState>().shared();
        crate::web_remote::ensure_config_hydrated(app.handle(), &shared);
        crate::web_remote::iroh::install_test_endpoint(app.handle(), &shared).await;
        crate::web_remote::registration::start(app.handle(), &shared);
        assert!(crate::web_remote::web_remote_status(app.handle().clone()).relay_running, "relay up, switch off");

        let reply = dispatch_request(app.handle(), request("web_remote_set_relay", serde_json::json!({"enabled": false}))).await;
        let status = reply.data.expect("relay-off succeeds");
        assert_eq!(status["relay_running"], false, "{status}");
        crate::web_remote::connect::relay_off_confirmed(&status).expect("the CLI accepts this reply");
        assert!(!crate::web_remote::web_remote_status(app.handle().clone()).relay_running, "stopped before the reply");
    }

    /// A live `connect` queued behind another relay transition, while
    /// `connect off` (or Settings) saves relay off: its own transition finds
    /// relay off, and the CLI fails as superseded instead of printing the
    /// success banner with a "still starting" note. The sign-in stays saved.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_live_connect_overtaken_by_a_relay_off_is_reported_superseded() {
        assert_live_connect_superseded(false).await;
    }

    /// Relay-off is saved after `connect` binds, before it installs the
    /// endpoint. The CLI must report that the newer setting took effect.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn a_live_connect_overtaken_during_relay_bind_is_reported_superseded() {
        assert_live_connect_superseded(true).await;
    }

    async fn assert_live_connect_superseded(during_bind: bool) {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::database::init_test_file_database(&dir.path().join("codemux.db"));
        crate::web_remote::update_config_headless(&db, |cfg| {
            cfg.enabled = true;
            cfg.lan_enabled = false;
            cfg.lan_explicitly_disabled = true;
            cfg.relay_mode_enabled = false;
            Ok(())
        })
        .unwrap();
        let session = serde_json::json!({
            "revision": db.auth_session_revision().unwrap(),
            "token": "live-connect",
            "expires_at": "2099-01-01T00:00:00Z",
            "user": {"id": "u1", "email": "owner@example.com", "name": null, "image": null},
        });
        let app = operation_app_with(db);
        app.manage(crate::web_remote::WebRemoteState::default());
        let shared = app.state::<crate::web_remote::WebRemoteState>().shared();
        shared.iroh.test_hooks().local_bind.store(true, std::sync::atomic::Ordering::Release);
        crate::web_remote::ensure_config_hydrated(app.handle(), &shared);

        let (held, bind_pause) = if during_bind {
            shared.registration.park_for_test();
            (None, Some(shared.iroh.test_hooks().pause_before_install()))
        } else {
            (Some(shared.iroh.transition().await.unwrap()), None)
        };
        let connect = tokio::spawn({
            let app = app.handle().clone();
            async move {
                dispatch_request(
                    &app,
                    request("web_remote_connect", serde_json::json!({"session": session})),
                )
                .await
            }
        });
        let resume_bind = tokio::time::timeout(std::time::Duration::from_secs(5), async {
            if let Some((bound, resume)) = bind_pause {
                bound.await.expect("connect bound a relay endpoint");
                Some(resume)
            } else {
                while !crate::web_remote::config_snapshot(app.handle()).relay_mode_enabled {
                    tokio::task::yield_now().await;
                }
                None
            }
        })
        .await
        .expect("connect reached the expected pause");
        crate::web_remote::commit_live_config(app.handle(), |cfg| {
            crate::web_remote::connect::apply_disconnect_request(cfg);
            Ok(((), true))
        })
        .unwrap();
        drop(held);
        if let Some(resume) = resume_bind {
            resume
                .send(())
                .expect("connect is still waiting to install the endpoint");
        }

        let reply = connect.await.unwrap();
        crate::web_remote::registration::stop(&shared);
        let data = reply.data.expect("the sign-in and settings were saved");
        assert_eq!(data["relay_outcome"], "superseded", "{data}");
        let refused = crate::web_remote::connect::live_connect_relay(&data).unwrap_err();
        assert!(refused.contains("turned relay off before this `connect` took effect"), "{refused}");
        let db = app.state::<crate::database::DatabaseStore>();
        assert!(crate::auth::load_token(&db).is_some(), "the sign-in is saved");
        assert!(!crate::web_remote::web_remote_status(app.handle().clone()).relay_running, "nothing started");
        assert!(shared.iroh.fully_stopped());
    }

    /// Live `connect off` against an instance whose database file rejects
    /// the settings write: the command fails, and relay stays on both in
    /// the running instance and on disk, so the CLI never reports it off.
    #[tokio::test]
    async fn a_live_relay_off_whose_settings_write_fails_is_reported_and_not_made() {
        let dir = tempfile::tempdir().unwrap();
        let db = crate::database::init_test_file_database(&dir.path().join("codemux.db"));
        crate::web_remote::update_config_headless(&db, |cfg| {
            cfg.enabled = true;
            cfg.lan_enabled = false;
            cfg.relay_mode_enabled = true;
            Ok(())
        })
        .unwrap();
        db.execute_batch_for_test(
            "CREATE TEMP TRIGGER fail_remote_settings BEFORE UPDATE ON settings
             WHEN NEW.key = 'web_remote.config' BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        );
        let app = operation_app_with(db);
        app.manage(crate::web_remote::WebRemoteState::default());
        let off = || dispatch_request(app.handle(), request("web_remote_set_relay", serde_json::json!({"enabled": false})));
        let db = app.state::<crate::database::DatabaseStore>();

        let failed = off().await;
        assert!(failed.error.as_deref().is_some_and(|error| error.contains("injected")), "{failed:?}");
        assert!(crate::web_remote::config_snapshot(app.handle()).relay_mode_enabled, "not switched off in memory");
        assert!(crate::web_remote::load_config_from_db(&db).relay_mode_enabled, "still on on disk");

        db.execute_batch_for_test("DROP TRIGGER fail_remote_settings;");
        let saved = off().await;
        assert!(saved.ok, "{:?}", saved.error);
        assert!(!crate::web_remote::config_snapshot(app.handle()).relay_mode_enabled);
        assert!(!crate::web_remote::load_config_from_db(&db).relay_mode_enabled, "saved off");
        // Already off: the row is written again, and a failure still surfaces.
        db.execute_batch_for_test(
            "CREATE TEMP TRIGGER fail_remote_settings BEFORE UPDATE ON settings
             WHEN NEW.key = 'web_remote.config' BEGIN SELECT RAISE(ABORT, 'injected'); END;",
        );
        assert!(!off().await.ok, "an unchanged switch is still saved and checked");
    }

    #[tokio::test]
    async fn socket_tool_call_matches_the_alias() {
        let app = operation_app();
        let arguments = serde_json::json!({"operation_id": "missing"});
        let called = dispatch_request(app.handle(), request("tool_call", serde_json::json!({"name": "operation_status", "arguments": arguments}))).await;
        assert!(called.ok, "a tool error is a result, not a failed request: {:?}", called.error);
        let result = called.data.unwrap();
        assert_eq!(result["isError"], true, "{result}");
        assert_eq!(result["structuredContent"]["error"]["code"], "operation_not_found");
        assert_eq!(result["structuredContent"]["error"]["retryable"], false);
        let alias = dispatch_request(app.handle(), request("operation_status", arguments)).await;
        assert!(!alias.ok);
        assert_eq!(alias.error.as_deref(), result["content"][0]["text"].as_str(), "the alias keeps its `code: message` text");

        // Bad arguments are tool errors with detail; null arguments are `{}`.
        let bogus = dispatch_request(app.handle(), request("tool_call", serde_json::json!({"name": "operation_status", "arguments": {"bogus": 1}}))).await;
        let bogus = bogus.data.unwrap();
        assert_eq!(bogus["structuredContent"]["error"]["code"], "invalid_arguments", "{bogus}");
        assert!(bogus["structuredContent"]["error"]["message"].as_str().unwrap().contains("bogus"), "{bogus}");
        let null = dispatch_request(app.handle(), request("tool_call", serde_json::json!({"name": "operation_status", "arguments": null}))).await;
        let null = null.data.unwrap();
        assert!(null["content"][0]["text"].as_str().unwrap().contains("operation_id"), "null reads as no arguments: {null}");

        // Unknown tools and malformed requests are failed requests.
        let unknown = dispatch_request(app.handle(), request("tool_call", serde_json::json!({"name": "nope"}))).await;
        assert_eq!(unknown.error.as_deref(), Some("unknown_tool: Unknown tool: nope"));
        let in_app_only = dispatch_request(app.handle(), request("tool_call", serde_json::json!({"name": "create_threads", "arguments": {}}))).await;
        assert!(refused_with(&in_app_only, "unknown_tool"), "{:?}", in_app_only.error);
        for params in [serde_json::json!({}), serde_json::json!({"name": 1}), serde_json::json!({"name": "thread_list", "extra": true}), Value::Null] {
            let malformed = dispatch_request(app.handle(), request("tool_call", params.clone())).await;
            assert!(refused_with(&malformed, "invalid_arguments"), "{params}: {:?}", malformed.error);
        }
    }

    #[tokio::test]
    async fn socket_tools_list_serves_the_outside_catalog() {
        use crate::agent_control::{ClientName, ControlAccess, ControlCaller};
        let app = tauri::test::mock_app();
        let owner = dispatch_request(app.handle(), request("tools_list", serde_json::json!({}))).await;
        assert!(owner.ok, "{:?}", owner.error);
        let owner = owner.data.unwrap();
        let catalog = |caller: &ControlCaller| serde_json::to_value(crate::agent_control::registry::tools_for(caller)).unwrap();
        assert_eq!(owner["tools"], catalog(&ControlCaller::trusted()));
        assert_eq!(owner["caller"], serde_json::json!({"principal": "local", "access": "full_access"}));

        let hermes = local(Some("Hermes Agent"), ControlAccess::ReadOnly);
        let narrowed = dispatch_request_as(app.handle(), &hermes, request("tools_list", Value::Null)).await;
        let narrowed = narrowed.data.unwrap();
        let name = ClientName::parse("Hermes Agent").unwrap();
        assert_eq!(narrowed["tools"], catalog(&ControlCaller::local(Some(&name), ControlAccess::ReadOnly)));
        assert_eq!(narrowed["caller"], serde_json::json!({"principal": "local:hermes-agent", "access": "read_only"}));
        let listed = narrowed["tools"].as_array().unwrap();
        assert!(listed.len() < owner["tools"].as_array().unwrap().len());
        assert!(listed.iter().all(|tool| tool["annotations"]["readOnlyHint"] == true), "read-only callers see read tools only");

        let unverified = dispatch_request_as(app.handle(), &SocketCaller::Unverified, request("tools_list", Value::Null)).await;
        assert!(unverified.ok, "{:?}", unverified.error);
        let unverified = unverified.data.unwrap();
        assert_eq!(unverified["tools"], catalog(&ControlCaller::unverified_socket()));
        assert_eq!(unverified["caller"], serde_json::json!({"principal": "socket:unverified", "access": "read_only"}));
        assert!(unverified["tools"].as_array().unwrap().iter().all(|tool| tool["annotations"]["readOnlyHint"] == true));

        let extra = dispatch_request(app.handle(), request("tools_list", serde_json::json!({"cursor": "x"}))).await;
        assert!(refused_with(&extra, "invalid_arguments"), "{:?}", extra.error);
    }

    #[tokio::test]
    async fn unverified_socket_can_call_registry_reads_but_not_writes() {
        let app = operation_app();
        let caller = SocketCaller::Unverified;
        let read = dispatch_request_as(app.handle(), &caller,
            request("tool_call", serde_json::json!({"name": "workspace_list", "arguments": {}}))).await;
        assert!(read.ok, "{:?}", read.error);
        assert_eq!(read.data.unwrap()["isError"], false);

        let write = dispatch_request_as(app.handle(), &caller,
            request("tool_call", serde_json::json!({"name": "workspace_create", "arguments": {"path": "/tmp"}}))).await;
        assert!(write.ok, "a registry refusal is a tool result: {:?}", write.error);
        assert_eq!(write.data.unwrap()["structuredContent"]["error"]["code"], "access_denied");
    }

    /// A persisted chat with no live session. A wait with `since` set to its
    /// current cursor parks until something changes or it times out.
    async fn waitable() -> (tauri::App<tauri::test::MockRuntime>, tempfile::TempDir, Value) {
        let app = operation_app();
        let root = tempfile::tempdir().unwrap();
        let workspace = app.state::<AppStateStore>().create_empty_workspace_at_path(root.path().to_path_buf()).0;
        app.manage(crate::commands::agent_chat::ProviderRegistry::new());
        app.state::<crate::database::DatabaseStore>()
            .upsert_agent_chat_session("socket-wait", &workspace, None, "claude")
            .unwrap();
        let target = serde_json::json!({"workspace_id": workspace, "thread_id": "socket-wait"});
        let status = dispatch_request(app.handle(), request("thread_status", target.clone())).await;
        assert!(status.ok, "{:?}", status.error);
        let mut wait = target;
        wait["since"] = status.data.unwrap()["wait_cursor"].clone();
        (app, root, wait)
    }

    /// A client connection served by `handle_client`, as the socket server
    /// runs it.
    fn connect(
        app: &tauri::App<tauri::test::MockRuntime>,
    ) -> (
        tokio::task::JoinHandle<Result<(), String>>,
        tokio::io::Lines<BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>>,
        tokio::io::WriteHalf<tokio::io::DuplexStream>,
    ) {
        let (client, server) = tokio::io::duplex(1 << 16);
        // A duplex stream has no kernel peer credentials. Supply this test
        // process as the verified peer so wait behavior reaches the handler.
        let served = tokio::spawn(handle_client(app.handle().clone(), server, Some(std::process::id())));
        let (reader, writer) = tokio::io::split(client);
        (served, BufReader::new(reader).lines(), writer)
    }

    async fn reply(replies: &mut tokio::io::Lines<BufReader<tokio::io::ReadHalf<tokio::io::DuplexStream>>>) -> ControlResponse {
        let line = tokio::time::timeout(std::time::Duration::from_secs(5), replies.next_line())
            .await
            .expect("a reply within 5 s")
            .unwrap()
            .expect("the connection is open");
        serde_json::from_str(&line).unwrap()
    }

    #[tokio::test]
    async fn socket_admin_is_refused_to_agent_processes() {
        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        let (client, server) = tokio::io::duplex(4096);
        let served = tokio::spawn(handle_client(app.handle().clone(), server, Some(std::process::id())));
        let (reader, mut writer) = tokio::io::split(client);
        let mut replies = BufReader::new(reader).lines();
        // Whatever it sends, including an owner proof.
        for command in ["web_remote_disable", "agent_connector_revoke_all", "owner_lock_set", "owner_lock_clear"] {
            let line = serde_json::json!({
                "command": command, "params": {}, "client": {"agent": {"kind": "1"}}, "owner_proof": "correct horse battery",
            });
            writer.write_all(format!("{line}\n").as_bytes()).await.unwrap();
            assert!(refused_with(&reply(&mut replies).await, "admin_refused"), "{command}");
        }
        writer.write_all(b"{\"command\":\"status\",\"params\":{},\"client\":{\"agent\":{\"kind\":\"1\"}}}\n").await.unwrap();
        assert!(reply(&mut replies).await.ok, "agents keep reads");
        drop((writer, replies));
        assert_eq!(served.await.unwrap(), Ok(()));
    }

    #[tokio::test]
    async fn socket_wait_ends_when_the_client_hangs_up() {
        let (app, _root, wait) = waitable().await;
        let mut long = wait;
        long["timeout_ms"] = serde_json::json!(600_000);
        for line in [
            serde_json::json!({"command": "thread_wait", "params": long}),
            serde_json::json!({"command": "tool_call", "params": {"name": "thread_wait", "arguments": long}}),
        ] {
            let (served, mut replies, mut writer) = connect(&app);
            writer.write_all(format!("{line}\n").as_bytes()).await.unwrap();
            let early = tokio::time::timeout(std::time::Duration::from_millis(300), replies.next_line()).await;
            assert!(early.is_err(), "the wait parks: {early:?}");
            drop((replies, writer));
            let ended = tokio::time::timeout(std::time::Duration::from_secs(5), served)
                .await
                .expect("a ten-minute wait ends as soon as its client hangs up");
            assert_eq!(ended.unwrap(), Ok(()), "{line}");
        }
    }

    #[tokio::test]
    async fn socket_keeps_a_pipelined_line_during_a_wait() {
        let (app, _root, wait) = waitable().await;
        let mut short = wait;
        short["timeout_ms"] = serde_json::json!(400);
        let (served, mut replies, mut writer) = connect(&app);
        // The later lines arrive while the wait is parked.
        let status = serde_json::json!({"command": "status"});
        let lines = format!("{}\n{status}\n{status}\n", serde_json::json!({"command": "thread_wait", "params": short}));
        writer.write_all(lines.as_bytes()).await.unwrap();
        let first = reply(&mut replies).await;
        assert!(first.ok, "{:?}", first.error);
        assert_eq!(first.data.unwrap()["timed_out"], true, "replies keep request order");
        for _ in 0..2 {
            let kept = reply(&mut replies).await;
            assert!(kept.ok, "every pipelined line was kept: {:?}", kept.error);
        }
        drop((replies, writer));
        assert_eq!(served.await.unwrap(), Ok(()));
    }

    #[tokio::test]
    async fn socket_wait_ends_when_a_client_pipelines_and_hangs_up() {
        let (app, _root, wait) = waitable().await;
        let mut long = wait;
        long["timeout_ms"] = serde_json::json!(600_000);
        let (served, mut replies, mut writer) = connect(&app);
        let lines = format!("{}\n{}\n", serde_json::json!({"command": "thread_wait", "params": long}), serde_json::json!({"command": "status"}));
        writer.write_all(lines.as_bytes()).await.unwrap();
        let early = tokio::time::timeout(std::time::Duration::from_millis(300), replies.next_line()).await;
        assert!(early.is_err(), "the wait parks with the second line held: {early:?}");
        drop((replies, writer));
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), served)
            .await
            .expect("a held line does not keep a ten-minute wait alive after its client hung up");
        assert_eq!(ended.unwrap(), Ok(()));
    }

    /// `thread_wait` that parks, followed by `held` pipelined status lines.
    fn wait_then_status_lines(wait: &Value, held: usize) -> String {
        let status = serde_json::json!({"command": "status"});
        format!("{}\n", serde_json::json!({"command": "thread_wait", "params": wait})) + &format!("{status}\n").repeat(held)
    }

    #[tokio::test]
    async fn socket_wait_ends_when_a_client_pipelines_to_the_limit_and_hangs_up() {
        let (app, _root, wait) = waitable().await;
        let mut long = wait;
        long["timeout_ms"] = serde_json::json!(600_000);
        let (served, mut replies, mut writer) = connect(&app);
        writer.write_all(wait_then_status_lines(&long, MAX_PIPELINED_LINES).as_bytes()).await.unwrap();
        let early = tokio::time::timeout(std::time::Duration::from_millis(300), replies.next_line()).await;
        assert!(early.is_err(), "the wait parks with {MAX_PIPELINED_LINES} lines held: {early:?}");
        drop((replies, writer));
        let ended = tokio::time::timeout(std::time::Duration::from_secs(5), served)
            .await
            .expect("lines held at the limit do not keep a ten-minute wait alive after its client hung up");
        assert_eq!(ended.unwrap(), Ok(()));
    }

    #[tokio::test]
    async fn socket_refuses_a_line_past_the_pipeline_limit() {
        let (app, _root, wait) = waitable().await;
        let mut long = wait;
        long["timeout_ms"] = serde_json::json!(600_000);
        let (served, mut replies, mut writer) = connect(&app);
        writer.write_all(wait_then_status_lines(&long, MAX_PIPELINED_LINES + 1).as_bytes()).await.unwrap();
        // The parked wait answers with the reason, then the connection closes
        // without answering the held lines.
        let refused = reply(&mut replies).await;
        assert!(refused_with(&refused, "resource_limit"), "{:?}", refused.error);
        let after = tokio::time::timeout(std::time::Duration::from_secs(5), replies.next_line())
            .await
            .expect("the connection closes after the refusal");
        assert!(matches!(after, Ok(None)), "no held line is answered: {after:?}");
        assert_eq!(served.await.unwrap(), Ok(()));
    }

    #[tokio::test]
    async fn socket_answers_a_line_it_cannot_read() {
        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        let (served, mut replies, mut writer) = connect(&app);
        // A newer client may send an access level this server does not know.
        let lines = "{\"command\":\"status\",\"client\":{\"access\":\"root\"}}\nnot json\n{\"command\":\"status\"}\n";
        writer.write_all(lines.as_bytes()).await.unwrap();
        for _ in 0..2 {
            let refused = reply(&mut replies).await;
            assert!(refused_with(&refused, "invalid_arguments"), "{:?}", refused.error);
            assert!(refused.error.unwrap().contains("Invalid control request JSON"));
            assert_eq!(refused.protocol_version, CONTROL_PROTOCOL_VERSION);
        }
        assert!(reply(&mut replies).await.ok, "the connection keeps serving");
        drop((replies, writer));
        assert_eq!(served.await.unwrap(), Ok(()));
    }

    #[cfg(target_os = "linux")]
    #[tokio::test]
    async fn unix_accept_reports_the_peer_pid() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("peer.sock");
        let listener = transport::bind(&path).unwrap();
        let accepted = tokio::spawn(async move { listener.accept().await.map(|(_, pid)| pid) });
        let _client = transport::connect(&path).await.unwrap();
        assert_eq!(accepted.await.unwrap().unwrap(), Some(std::process::id()));
    }

    #[test]
    fn envelope_is_backward_compatible() {
        let line = r#"{"command":"notify","params":{"message":"hi"},"client":{"name":"hermes","access":"supervised"}}"#;
        let old_server: ControlRequest = serde_json::from_str(line).unwrap();
        assert_eq!((old_server.command.as_str(), &old_server.params), ("notify", &serde_json::json!({"message":"hi"})));
        let envelope: ControlEnvelope = serde_json::from_str(line).unwrap();
        assert_eq!(envelope.client, Some(ControlClient { name: Some("hermes".into()), access: Some(crate::agent_control::ControlAccess::Supervised), agent: None }));
        let old_client: ControlEnvelope = serde_json::from_str(r#"{"command":"status"}"#).unwrap();
        assert_eq!((old_client.request.command.as_str(), old_client.client), ("status", None));
        assert_eq!(old_client.request.params, Value::Null, "params keep their default");
        let today = request("notify", serde_json::json!({"message":"hi","n":1}));
        let bare = serde_json::to_string(&today).unwrap();
        let wrapped = serde_json::to_string(&ControlEnvelope { request: today, client: None, owner_proof: None }).unwrap();
        assert_eq!(wrapped, bare, "an owner's line is byte-identical to a bare request");
    }

    #[tokio::test]
    async fn read_only_local_clients_cannot_write() {
        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        let read_only = local(Some("reader"), crate::agent_control::ControlAccess::ReadOnly);
        let refused = dispatch_request_as(app.handle(), &read_only, request("notify", serde_json::json!({"message":"x"}))).await;
        assert!(!refused.ok);
        assert!(refused.error.as_deref().unwrap().starts_with("access_denied: "), "{:?}", refused.error);
        assert_eq!(refused.protocol_version, CONTROL_PROTOCOL_VERSION);
        assert!(app.state::<AppStateStore>().snapshot().notifications.is_empty(), "the handler never ran");
        let status = dispatch_request_as(app.handle(), &read_only, request("status", serde_json::json!({}))).await;
        assert!(status.ok, "{:?}", status.error);
        let unnamed = local(None, crate::agent_control::ControlAccess::ReadOnly);
        let refused = dispatch_request_as(app.handle(), &unnamed, request("web_remote_disable", serde_json::json!({}))).await;
        assert!(refused.error.as_deref().unwrap().starts_with("access_denied: "), "narrowing applies to the owner too");
    }

    #[tokio::test]
    async fn read_only_viewport_status_does_not_create_a_browser_session_or_pane() {
        use tauri::Manager;

        let app = tauri::test::mock_app();
        let state = AppStateStore::default();
        let root = tempfile::tempdir().unwrap();
        let workspace_id = state.create_empty_workspace_at_path(root.path().to_path_buf()).0;
        app.manage(state);
        app.manage(crate::agent_browser::AgentBrowserManager::default());
        app.manage(crate::observability::ObservabilityStore::default());
        let read_only = local(Some("reader"), crate::agent_control::ControlAccess::ReadOnly);
        let before = app.state::<AppStateStore>().snapshot();
        for params in [
            serde_json::json!({ "workspace_id": workspace_id, "action": { "kind": "viewport_status" } }),
            serde_json::json!({ "action": { "kind": "viewport_status" } }),
        ] {
            let response = dispatch_request_as(app.handle(), &read_only, request("browser_automation", params)).await;
            assert!(!response.ok, "an unstarted browser has no viewport");
            let after = app.state::<AppStateStore>().snapshot();
            assert!(after.agent_browser_sessions.is_empty());
            assert!(after.browser_sessions.is_empty());
            assert_eq!(serde_json::to_value(&after.workspaces).unwrap(),
                serde_json::to_value(&before.workspaces).unwrap(), "viewport query changed the pane tree");
        }
    }

    #[tokio::test]
    async fn supervised_local_clients_cannot_run_setup_scripts() {
        let app = tauri::test::mock_app();
        app.manage(AppStateStore::default());
        app.manage(crate::database::DatabaseStore::new_in_memory());
        let supervised = local(Some("hermes"), crate::agent_control::ControlAccess::Supervised);
        for command in ["create_workspace", "rerun_setup", "unarchive_workspace", "create_worktree_workspace"] {
            let refused = dispatch_request_as(app.handle(), &supervised, request(command, serde_json::json!({"path":"/nonexistent"}))).await;
            assert!(refused.error.as_deref().unwrap().starts_with("access_denied: "), "{command}: {:?}", refused.error);
        }
        let notify = dispatch_request_as(app.handle(), &supervised, request("notify", serde_json::json!({"message":"x"}))).await;
        assert!(notify.ok, "supervised clients keep ordinary writes: {:?}", notify.error);
    }

    #[cfg(unix)]
    #[test]
    fn socket_candidates_fall_back_to_run_user_only_when_xdg_is_unset() {
        use std::os::unix::fs::MetadataExt;
        let run_user = tempfile::tempdir().unwrap();
        let uid = fs::metadata(run_user.path()).unwrap().uid();
        let socket_file = format!("{SOCKET_BASENAME}.sock");
        let fallback = PathBuf::from("/fallback-dir/codemux.sock");
        let tmp = || Some(fallback.clone());

        let xdg = PathBuf::from("/xdg/runtime");
        let only_xdg = socket_candidates(Some(xdg.clone()), run_user.path(), uid, || panic!("the fallback is not consulted"));
        assert_eq!(only_xdg, vec![xdg.join(&socket_file)], "a set XDG_RUNTIME_DIR is the only candidate");

        assert_eq!(socket_candidates(None, run_user.path(), uid, tmp), vec![fallback.clone()], "no runtime dir yet");
        let own = run_user.path().join(uid.to_string());
        fs::create_dir(&own).unwrap();
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(&own, fs::Permissions::from_mode(0o700)).unwrap();
        assert_eq!(
            socket_candidates(None, run_user.path(), uid, tmp),
            vec![own.join(&socket_file), fallback.clone()],
            "the systemd runtime dir comes before the /tmp fallback"
        );
        fs::set_permissions(&own, fs::Permissions::from_mode(0o755)).unwrap();
        assert_eq!(socket_candidates(None, run_user.path(), uid, tmp), vec![fallback.clone()], "a shared runtime dir is not used");
        let foreign = run_user.path().join((uid + 1).to_string());
        fs::create_dir(&foreign).unwrap();
        assert_eq!(
            socket_candidates(None, run_user.path(), uid + 1, tmp),
            vec![fallback.clone()],
            "a runtime dir the uid does not own is never used"
        );
    }

    /// Clients look up the /tmp fallback on every request, so the lookup must
    /// not create the dir (or log), which is the server's part.
    #[cfg(unix)]
    #[test]
    fn client_fallback_lookup_creates_nothing_and_skips_foreign_dirs() {
        use std::os::unix::fs::MetadataExt;
        let root = private_control_test_dir();
        let uid = fs::metadata(root.path()).unwrap().uid();
        let socket_file = format!("{SOCKET_BASENAME}.sock");
        let missing = root.path().join("not-yet");
        assert_eq!(client_fallback_socket(missing.clone(), uid), Some(missing.join(&socket_file)), "names where the server would listen");
        assert!(!missing.exists(), "a client never creates the fallback dir");
        let own = root.path().to_path_buf();
        assert_eq!(client_fallback_socket(own.clone(), uid), Some(own.join(&socket_file)));
        assert_eq!(client_fallback_socket(own, uid + 1), None, "a dir another uid owns is never used");
    }

    #[cfg(unix)]
    #[test]
    fn private_runtime_directory_rejects_symlinks_and_shared_modes() {
        use std::os::unix::fs::{MetadataExt, PermissionsExt};
        let root = tempfile::tempdir().unwrap();
        let uid = fs::metadata(root.path()).unwrap().uid();
        let private = root.path().join("private");
        fs::create_dir(&private).unwrap();
        fs::set_permissions(&private, fs::Permissions::from_mode(0o700)).unwrap();
        assert!(private_runtime_dir(&private, uid));
        assert!(!private_runtime_dir(&private, uid.wrapping_add(1)));
        let link = root.path().join("link");
        std::os::unix::fs::symlink(&private, &link).unwrap();
        assert!(!private_runtime_dir(&link, uid));
        fs::set_permissions(&private, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(!private_runtime_dir(&private, uid));
    }

    /// A one-connection-at-a-time line server: answers every line with
    /// `version` and records `(connection, command)`.
    #[cfg(unix)]
    fn spawn_line_server(
        path: &std::path::Path,
        version: u32,
    ) -> (tokio::task::JoinHandle<()>, std::sync::Arc<std::sync::Mutex<Vec<(usize, String)>>>) {
        let listener = transport::bind(path).unwrap();
        let seen = std::sync::Arc::new(std::sync::Mutex::new(Vec::new()));
        let recorded = seen.clone();
        let server = tokio::spawn(async move {
            for connection in 0.. {
                let Ok((stream, _)) = listener.accept().await else { return };
                let (reader, mut writer) = tokio::io::split(stream);
                let mut lines = BufReader::new(reader).lines();
                while let Ok(Some(line)) = lines.next_line().await {
                    let command = serde_json::from_str::<Value>(&line).unwrap()["command"].as_str().unwrap().to_owned();
                    recorded.lock().unwrap().push((connection, command));
                    let reply = serde_json::json!({"ok":true,"protocol_version":version,"data":{},"error":null});
                    writer.write_all(format!("{reply}\n").as_bytes()).await.unwrap();
                }
            }
        });
        (server, seen)
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn reachable_means_a_candidate_answers() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.sock");
        let stale = dir.path().join("stale.sock");
        drop(std::os::unix::net::UnixListener::bind(&stale).unwrap());
        let live = dir.path().join("live.sock");
        let (server, _) = spawn_line_server(&live, CONTROL_PROTOCOL_VERSION);
        assert!(!any_answers(&[]));
        assert!(!any_answers(&[missing.clone(), stale.clone()]), "a stale socket file is not a running app");
        assert!(any_answers(&[missing, stale, live]));
        server.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn clients_skip_missing_and_stale_sockets() {
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.sock");
        // A crashed app leaves its socket file behind: connecting is refused.
        let stale = dir.path().join("stale.sock");
        drop(std::os::unix::net::UnixListener::bind(&stale).unwrap());
        let live = dir.path().join("live.sock");
        let (server, seen) = spawn_line_server(&live, CONTROL_PROTOCOL_VERSION);

        let candidates = [missing.clone(), stale.clone(), live];
        let reply = send_control_request_to(&candidates, request("status", serde_json::json!({})), None).await.unwrap();
        assert!(reply.ok);
        assert_eq!(*seen.lock().unwrap(), vec![(0, "status".to_owned())]);

        // A narrowed client's probe and request share one connection.
        let read_only = ControlClient { name: None, access: Some(crate::agent_control::ControlAccess::ReadOnly), agent: None };
        let reply = send_control_request_to(&candidates, request("notify", serde_json::json!({})), Some(&read_only)).await.unwrap();
        assert!(reply.ok);
        assert_eq!(
            *seen.lock().unwrap(),
            vec![(0, "status".to_owned()), (1, "status".to_owned()), (1, "notify".to_owned())]
        );

        let error = send_control_request_to(&[missing, stale], request("status", serde_json::json!({})), None)
            .await.unwrap_err();
        assert!(error.starts_with("Failed to connect to Codemux control endpoint: ") && error.contains("refused"), "the last error: {error}");
        let error = send_control_request_to(&[], request("status", serde_json::json!({})), None).await.unwrap_err();
        assert_eq!(error, "Control socket path unavailable");
        server.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mcp_deadline_accept_and_hang_has_unknown_outcome() {
        use std::time::Duration;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("hang.sock");
        let listener = transport::bind(&path).unwrap();
        let (sent, received) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut lines = BufReader::new(stream).lines();
            sent.send(lines.next_line().await.unwrap().unwrap()).unwrap();
            std::future::pending::<()>().await;
        });
        let error = tokio::time::timeout(Duration::from_secs(1), send_mcp_control_request_to(
            &[path], request("notify", serde_json::json!({})), None,
            Duration::from_millis(20), Duration::from_millis(40),
        )).await.unwrap().unwrap_err();
        assert!(received.await.unwrap().contains("notify"));
        assert!(error.outcome_unknown, "{error}");
        assert!(error.to_string().contains("outcome is unknown"));
        server.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn mcp_deadline_bounds_a_stalled_write() {
        use std::time::Duration;
        let (stream, _unread_peer) = tokio::io::duplex(64);
        let connection = Connection::from_stream(stream);
        let error = tokio::time::timeout(Duration::from_secs(1), connection.mcp_exchange(
            request("notify", serde_json::json!({"message":"x".repeat(256 * 1024)})), None,
            tokio::time::Instant::now() + Duration::from_millis(30),
        )).await.unwrap().unwrap_err();
        assert!(error.outcome_unknown, "a partial write may be admitted on EOF: {error}");
        assert!(error.to_string().contains("Timed out"));
    }

    #[tokio::test(start_paused = true)]
    async fn mcp_deadline_partial_write_recovers_without_duplicating_bytes() {
        use std::time::Duration;
        let envelope = ControlEnvelope { request: request("notify", serde_json::json!({})), client: None, owner_proof: None };
        // Fit all the JSON, but not the newline, before the writer stalls.
        let capacity = serde_json::to_vec(&envelope).unwrap().len();
        let (stream, peer) = tokio::io::duplex(capacity);
        let connection = Connection::from_stream(stream);
        let error = connection.mcp_exchange(envelope.request, None,
            tokio::time::Instant::now() + Duration::from_millis(20)).await.unwrap_err();
        assert!(error.outcome_unknown);
        let mut pending = error.pending_mutation.unwrap();
        assert!(*pending.borrow(), "the incomplete write is still unresolved");
        // Recovery finishes the line without duplicating any partial write,
        // and retains the connection until the app acknowledges completion.
        let (reader, mut writer) = tokio::io::split(peer);
        let mut lines = BufReader::new(reader).lines();
        let line = lines.next_line().await.unwrap().unwrap();
        assert_eq!(serde_json::from_str::<ControlEnvelope>(&line).unwrap().request.command, "notify");
        assert!(*pending.borrow());
        writer.write_all(b"{\"ok\":true,\"data\":null}\n").await.unwrap();
        pending.wait_for(|pending| !pending).await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn mcp_deadline_bounds_the_access_probe_without_admitting_the_request() {
        use std::time::Duration;
        let (stream, peer) = tokio::io::duplex(4096);
        let connection = Connection::from_stream(stream);
        let (sent, received) = tokio::sync::oneshot::channel();
        let server = tokio::spawn(async move {
            let mut lines = BufReader::new(peer).lines();
            sent.send(lines.next_line().await.unwrap().unwrap()).unwrap();
            assert!(lines.next_line().await.unwrap().is_none(), "the mutation must not follow a hung probe");
        });
        let client = ControlClient { name: None, access: Some(crate::agent_control::ControlAccess::ReadOnly), agent: None };
        let error = tokio::time::timeout(Duration::from_secs(1), connection.mcp_exchange(
            request("notify", serde_json::json!({})), Some(&client),
            tokio::time::Instant::now() + Duration::from_millis(30),
        )).await.unwrap().unwrap_err();
        assert_eq!(serde_json::from_str::<Value>(&received.await.unwrap()).unwrap()["command"], "status");
        assert!(!error.outcome_unknown, "{error}");
        server.await.unwrap();
    }

    #[tokio::test(start_paused = true)]
    async fn mcp_deadline_access_probe_and_request_share_one_budget() {
        use std::time::Duration;
        let (stream, peer) = tokio::io::duplex(4096);
        let connection = Connection::from_stream(stream);
        let server = tokio::spawn(async move {
            let (reader, mut writer) = tokio::io::split(peer);
            let mut lines = BufReader::new(reader).lines();
            for _ in 0..2 {
                lines.next_line().await.unwrap().unwrap();
                tokio::time::sleep(Duration::from_millis(50)).await;
                let reply = b"{\"ok\":true,\"protocol_version\":2,\"data\":null,\"error\":null}\n";
                let _ = writer.write_all(reply).await;
            }
        });
        let client = ControlClient { name: None, access: Some(crate::agent_control::ControlAccess::ReadOnly), agent: None };
        let error = connection.mcp_exchange(request("notify", serde_json::json!({})), Some(&client),
            tokio::time::Instant::now() + Duration::from_millis(80)).await.unwrap_err();
        assert!(error.outcome_unknown, "the probe succeeded but the mutation did not finish: {error}");
        server.abort();
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn mcp_deadline_fallback_sockets_reach_the_live_endpoint() {
        use std::time::Duration;
        let dir = tempfile::tempdir().unwrap();
        let missing = dir.path().join("missing.sock");
        let stale = dir.path().join("stale.sock");
        drop(std::os::unix::net::UnixListener::bind(&stale).unwrap());
        let live = dir.path().join("live.sock");
        let (server, seen) = spawn_line_server(&live, CONTROL_PROTOCOL_VERSION);
        let reply = send_mcp_control_request_to(&[missing, stale, live], request("status", serde_json::json!({})), None,
            Duration::from_millis(100), Duration::from_millis(200)).await.unwrap();
        assert!(reply.ok);
        assert_eq!(*seen.lock().unwrap(), vec![(0, "status".to_owned())]);
        server.abort();
    }

    #[tokio::test(start_paused = true)]
    async fn mcp_deadline_connect_budget_is_total_across_fallbacks() {
        use std::time::Duration;
        let attempts = std::sync::atomic::AtomicUsize::new(0);
        let candidates: Vec<_> = (0..5).map(|i| PathBuf::from(i.to_string())).collect();
        let open = Connection::open_with(&candidates, |_| async {
            attempts.fetch_add(1, std::sync::atomic::Ordering::SeqCst);
            tokio::time::sleep(Duration::from_millis(40)).await;
            Err(std::io::Error::from(std::io::ErrorKind::NotFound))
        });
        let error = tokio::time::timeout(Duration::from_secs(1), mcp_connect(open, Duration::from_millis(60),
            tokio::time::Instant::now() + Duration::from_secs(1))).await.unwrap().err().unwrap();
        assert!(!error.outcome_unknown);
        assert!(error.to_string().contains("Timed out connecting"));
        assert_eq!(attempts.load(std::sync::atomic::Ordering::SeqCst), 2, "the budget is not renewed for each socket");
    }

    #[tokio::test(start_paused = true)]
    async fn mcp_deadline_closed_or_invalid_exchanges_do_not_quarantine() {
        for reply in [None, Some("not json\n")] {
            let (stream, peer) = tokio::io::duplex(4096);
            let backend = tokio::spawn(async move {
                let (reader, mut writer) = tokio::io::split(peer);
                BufReader::new(reader).lines().next_line().await.unwrap().unwrap();
                if let Some(reply) = reply {
                    writer.write_all(reply.as_bytes()).await.unwrap();
                }
            });
            let error = Connection::from_stream(stream).mcp_exchange(request("notify", serde_json::json!({})), None,
                tokio::time::Instant::now() + std::time::Duration::from_secs(1)).await.unwrap_err();
            assert!(error.outcome_unknown);
            assert!(error.pending_mutation.is_none(), "a completed exchange has nothing left to await: {error}");
            backend.await.unwrap();
        }
        let (stream, peer) = tokio::io::duplex(4096);
        drop(peer);
        let error = Connection::from_stream(stream).mcp_exchange(request("notify", serde_json::json!({})), None,
            tokio::time::Instant::now() + std::time::Duration::from_secs(1)).await.unwrap_err();
        assert!(error.to_string().contains("Failed to send request"));
        assert!(error.pending_mutation.is_none(), "write errors must not quarantine");
    }

    #[tokio::test(start_paused = true)]
    async fn mcp_deadline_read_timeouts_do_not_quarantine() {
        for (command, params) in [
            ("status", serde_json::json!({})),
            ("get_app_state", serde_json::json!({})),
            ("read_terminal", serde_json::json!({})),
            ("port_list", serde_json::json!({})),
            ("browser_automation", serde_json::json!({"action":{"kind":"snapshot"}})),
            ("browser_automation", serde_json::json!({"action":{"kind":"screenshot"}})),
            ("browser_automation", serde_json::json!({"action":{"kind":"console"}})),
        ] {
            let (stream, _peer) = tokio::io::duplex(4096);
            let error = Connection::from_stream(stream).mcp_exchange(request(command, params), None,
                tokio::time::Instant::now() + std::time::Duration::from_millis(10)).await.unwrap_err();
            assert!(error.outcome_unknown, "the read was admitted: {command}");
            assert!(error.pending_mutation.is_none(), "reads must not pause mutations: {command}");
        }
    }

    #[tokio::test(start_paused = true)]
    async fn mcp_deadline_allows_slow_direct_commands_to_finish() {
        use std::time::Duration;
        for (command, params) in [
            ("create_worktree_workspace", serde_json::json!({})),
            ("close_workspace", serde_json::json!({})),
            ("archive_workspace", serde_json::json!({})),
            ("list_github_issues", serde_json::json!({})),
            ("tool_call", serde_json::json!({"name":"thread_launch","arguments":{}})),
            ("tool_call", serde_json::json!({"name":"plugin_invoke","arguments":{}})),
        ] {
            let (stream, peer) = tokio::io::duplex(4096);
            let backend = tokio::spawn(async move {
                let (reader, mut writer) = tokio::io::split(peer);
                BufReader::new(reader).lines().next_line().await.unwrap().unwrap();
                tokio::time::sleep(Duration::from_secs(40)).await;
                writer.write_all(b"{\"ok\":true,\"protocol_version\":2,\"data\":null,\"error\":null}\n").await.unwrap();
            });
            let request = request(command, params);
            let started = tokio::time::Instant::now();
            let deadline = started + mcp_control_budget(&request);
            let response = Connection::from_stream(stream).mcp_exchange(request, None, deadline).await.unwrap();
            assert!(response.ok, "{command}");
            assert!(started.elapsed() > Duration::from_secs(25), "legitimate work outlives the old cutoff");
            backend.await.unwrap();
        }
    }

    #[test]
    fn mcp_deadline_preserves_explicit_controller_wait_budgets() {
        use std::time::Duration;
        for params in [serde_json::json!({}), serde_json::json!({"timeout_ms":50_000}),
            serde_json::json!({"timeout_ms":600_000}), serde_json::json!({"timeout_ms":u64::MAX})] {
            let alias = mcp_control_budget(&request("thread_wait", params.clone()));
            let registry = mcp_control_budget(&request("tool_call", serde_json::json!({"name":"thread_wait","arguments":params})));
            assert_eq!(alias, registry, "old-app aliases retain the same wait budget");
            assert!(alias >= Duration::from_secs(300));
        }
        let wait = request("tool_call", serde_json::json!({"name":"thread_wait","arguments":{"timeout_ms":600_000}}));
        assert_eq!(mcp_control_budget(&wait), Duration::from_secs(615));
        for command in ["status", "create_workspace", "create_worktree_workspace", "close_workspace", "archive_workspace",
            "unarchive_workspace", "apply_preset", "list_github_issues", "get_github_issue", "link_workspace_issue", "tool_call"] {
            assert_eq!(mcp_control_budget(&request(command, serde_json::json!({}))), Duration::from_secs(300), "{command}");
        }
        let browser = mcp_control_budget(&request("browser_automation", serde_json::json!({})));
        assert_eq!(browser, Duration::from_secs(105));
        assert!(browser > Duration::from_secs(30 + 60), "viewport plus open need startup overhead");
        assert!(browser < crate::mcp::runtime::BROWSER_RELAY_TIMEOUT);
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn narrowed_access_refuses_an_old_server() {
        let dir = tempfile::tempdir().unwrap();
        let path = [dir.path().join("old.sock")];
        let (server, seen) = spawn_line_server(&path[0], 1);
        let commands = || seen.lock().unwrap().iter().map(|(_, command)| command.clone()).collect::<Vec<_>>();
        let read_only = ControlClient { name: None, access: Some(crate::agent_control::ControlAccess::ReadOnly), agent: None };
        let error = send_control_request_to(&path, request("notify", serde_json::json!({"message":"x"})), Some(&read_only))
            .await.unwrap_err();
        assert!(error.starts_with("server_too_old: "), "{error}");
        assert_eq!(commands(), vec!["status"], "the real request never reached the old server");
        // A full-access or unnamed client keeps today's behaviour with an old app.
        let named = ControlClient { name: Some("bot".into()), access: None, agent: None };
        let reply = send_control_request_to(&path, request("notify", serde_json::json!({})), Some(&named)).await.unwrap();
        assert!(reply.ok);
        assert_eq!(commands(), vec!["status", "notify"]);
        server.abort();
    }

    /// A long-lived narrowed client (`codemux mcp --access read-only`) can
    /// outlive the app it first reached: an older build may come up on the
    /// same socket. The answer of one connection says nothing about the
    /// server behind the next one.
    #[cfg(unix)]
    #[tokio::test]
    async fn narrowed_client_refuses_an_old_server_that_replaced_a_new_one() {
        let dir = private_control_test_dir();
        let path = [dir.path().join(format!("{SOCKET_BASENAME}.sock"))];
        let read_only = ControlClient { name: None, access: Some(crate::agent_control::ControlAccess::ReadOnly), agent: None };

        let (new_app, seen) = spawn_line_server(&path[0], CONTROL_PROTOCOL_VERSION);
        let reply = send_control_request_to(&path, request("notify", serde_json::json!({})), Some(&read_only))
            .await.unwrap();
        assert!(reply.ok);
        assert_eq!(*seen.lock().unwrap(), vec![(0, "status".to_owned()), (0, "notify".to_owned())]);
        new_app.abort();
        assert!(new_app.await.unwrap_err().is_cancelled());

        // `bind` replaces the socket file, as a restarted app does.
        let (old_app, seen) = spawn_line_server(&path[0], 1);
        let error = send_control_request_to(&path, request("notify", serde_json::json!({})), Some(&read_only))
            .await.unwrap_err();
        assert!(error.starts_with("server_too_old: "), "{error}");
        assert_eq!(*seen.lock().unwrap(), vec![(0, "status".to_owned())], "the request never reached the older app");
        old_app.abort();
    }

    fn port(port: u16, ws: Option<&str>, label: Option<&str>) -> PortInfoSnapshot {
        PortInfoSnapshot {
            port,
            pid: 1000 + port as u32,
            process_name: format!("proc-{port}"),
            workspace_id: ws.map(str::to_string),
            label: label.map(str::to_string),
            source: None,
        }
    }

    // ─── port_list filter (socket command behaviour) ────────────────────
    //
    // The `port_list` socket command runs this filter directly on
    // `AppStateSnapshot::detected_ports`. The MCP tool of the same name
    // forwards the optional `workspace_id` argument unchanged, so anything
    // we promise here is also the MCP-tool contract.

    /// `codemux reload-ui` only ever reloads the desktop webview. Headless
    /// `codemux serve` has none and must say so instead of doing anything.
    #[tokio::test]
    async fn reload_ui_is_refused_without_a_desktop_window() {
        let serve = tauri::test::mock_app();
        serve.manage(crate::AppMode::ServeHeadless);
        let request = || ControlRequest {
            command: "reload_ui".into(),
            params: serde_json::json!({}),
        };
        let response = dispatch_request(serve.handle(), request()).await;
        assert!(!response.ok);
        assert_eq!(response.error.as_deref(), Some("not available in headless serve mode"));

        let windowless = tauri::test::mock_app();
        let response = dispatch_request(windowless.handle(), request()).await;
        assert!(!response.ok);
        assert_eq!(response.error.as_deref(), Some("The Codemux window is not open"));
    }

    #[test]
    fn port_list_filter_no_filter_returns_all() {
        let ports = vec![
            port(3000, Some("ws-a"), Some("next")),
            port(8080, None, None),
            port(4173, Some("ws-b"), Some("vite")),
        ];
        let filtered = filter_ports_by_workspace(&ports, None);
        assert_eq!(filtered.len(), 3);
    }

    #[test]
    fn port_list_filter_by_workspace_id() {
        let ports = vec![
            port(3000, Some("ws-a"), Some("next")),
            port(8080, None, None),
            port(4173, Some("ws-b"), Some("vite")),
            port(5173, Some("ws-a"), Some("vite")),
        ];
        let filtered = filter_ports_by_workspace(&ports, Some("ws-a"));
        let ports_only: Vec<u16> = filtered.iter().map(|p| p.port).collect();
        assert_eq!(ports_only, vec![3000, 5173]);
    }

    #[test]
    fn port_list_filter_excludes_unscoped_ports() {
        // A port with no `workspace_id` must NOT match any workspace filter
        // — including an empty-string filter — otherwise vexis-agent's
        // brain sees "ports owned by no workspace" leak into a workspace
        // query. The bug would be silent on the wire (just extra ports)
        // but very confusing for the agent.
        let ports = vec![port(8080, None, None), port(3000, Some("ws-a"), None)];
        let filtered = filter_ports_by_workspace(&ports, Some(""));
        assert!(filtered.is_empty());
    }

    #[test]
    fn port_list_filter_unknown_workspace_returns_empty() {
        let ports = vec![
            port(3000, Some("ws-a"), None),
            port(4173, Some("ws-b"), None),
        ];
        let filtered = filter_ports_by_workspace(&ports, Some("ws-nonexistent"));
        assert!(filtered.is_empty());
    }

    // ─── should_create_browser_pane (GUI-mode background browsing gate) ─

    #[test]
    fn should_create_pane_when_detached_and_not_dismissed_and_not_gui_mode() {
        // The flag-off path always creates.
        assert!(should_create_browser_pane(false, false, false));
    }

    #[test]
    fn should_not_create_pane_when_already_attached() {
        assert!(!should_create_browser_pane(true, false, false));
    }

    #[test]
    fn should_not_create_pane_when_user_dismissed() {
        assert!(!should_create_browser_pane(false, true, false));
    }

    #[test]
    fn should_not_create_pane_in_gui_background_mode_even_if_otherwise_eligible() {
        // The core GUI-mode gate: an otherwise-eligible detached,
        // non-dismissed session must NOT get a pane when GUI background
        // mode applies (Agent Chat beta on).
        assert!(!should_create_browser_pane(false, false, true));
    }

    #[test]
    fn gui_background_mode_does_not_override_already_attached_or_dismissed() {
        assert!(!should_create_browser_pane(true, false, true));
        assert!(!should_create_browser_pane(false, true, true));
    }

    #[test]
    fn legacy_fallback_always_creates_pane_regardless_of_gui_flag() {
        // The no-workspace-context fallback has no AgentBrowserSession to
        // surface a background browser through (no chip / indicator /
        // peek), so GUI background mode must NOT suppress the pane there —
        // a visible pane is the only safe behavior. Regression guard
        // against re-adding the gate on this path.
        assert!(should_create_legacy_browser_pane(true, false));
        assert!(should_create_legacy_browser_pane(true, true));
    }

    #[test]
    fn legacy_fallback_skips_creation_when_a_browser_session_already_exists() {
        // Pre-existing behavior, unchanged in both modes: the legacy path
        // only bootstraps a pane when no browser session exists yet.
        assert!(!should_create_legacy_browser_pane(false, false));
        assert!(!should_create_legacy_browser_pane(false, true));
    }

    // ─── resolve_workspace_id_by_cwd (browser routing fallback) ─────────
    //
    // Backs the Layer B cwd fallback in the `browser_automation` handler:
    // when an env-less caller (agent-chat Bash subprocess, OpenCode's
    // shared server, an MCP caller without `CODEMUX_WORKSPACE_ID`) sends an
    // empty `workspace_id` plus a `cwd` hint, the browser pane must resolve
    // to the *agent's* workspace, not whatever workspace the user is
    // viewing. Matching is purely lexical (no `fs::canonicalize`), so these
    // fixtures use paths that need not exist on disk.

    /// Minimal `WorkspaceSnapshot` fixture varying only the fields the
    /// resolver reads (`workspace_id`, `cwd`, `worktree_path`); mirrors the
    /// pattern used by `workspaces_sync`'s `make_ws`.
    fn ws(id: &str, cwd: &str, worktree_path: Option<&str>) -> crate::state::WorkspaceSnapshot {
        use crate::state::*;
        WorkspaceSnapshot {
            workspace_id: WorkspaceId(id.to_string()),
            is_git: true,
            title: id.to_string(),
            workspace_type: WorkspaceType::Standard,
            cwd: cwd.to_string(),
            git_branch: None,
            git_ahead: 0,
            git_behind: 0,
            git_additions: 0,
            git_deletions: 0,
            git_changed_files: 0,
            notification_count: 0,
            latest_agent_state: None,
            worktree_path: worktree_path.map(str::to_string),
            project_root: None,
            project_uid: None,
            workspace_kind: None,
            protected: false,
            divergent_copy: false,
            pr_number: None,
            pr_state: None,
            pr_url: None,
            pr_head_branch: None,
            prs: Vec::new(),
            base_branch: None,
            provider_kind: None,
            linked_issue: None,
            notifications_muted: false,
            pinned_at: None,
            tabs: Vec::new(),
            active_tab_id: String::new(),
            active_surface_id: SurfaceId(String::new()),
            surfaces: Vec::new(),
            host_id: None,
            remote_cwd: None,
            remote_root: None,
            attach_only: false,
            imported_snapshot_only: Some(false),
            last_active_at: None,
            last_visited_at: None,
            parent_workspace_id: None,
        }
    }

    // ─── resolve_browser_workspace_id (id validation + cwd fallback) ────

    #[test]
    fn browser_workspace_known_id_wins_over_cwd() {
        let workspaces = vec![ws("ws-a", "/home/user/proj-a", None), ws("ws-b", "/home/user/proj-b", None)];
        assert_eq!(
            resolve_browser_workspace_id(&workspaces, "ws-b", "/home/user/proj-a"),
            ("ws-b".to_string(), false)
        );
    }

    #[test]
    fn browser_workspace_unknown_id_falls_back_to_cwd() {
        // A stale `_meta` / env id (workspace closed, app restarted) must
        // not mint a phantom `ws-<id>` session; the cwd hint takes over.
        let workspaces = vec![ws("ws-a", "/home/user/proj-a", None)];
        assert_eq!(
            resolve_browser_workspace_id(&workspaces, "ws-zombie", "/home/user/proj-a/src"),
            ("ws-a".to_string(), true)
        );
    }

    #[test]
    fn browser_workspace_unknown_id_without_cwd_is_legacy_global() {
        let workspaces = vec![ws("ws-a", "/home/user/proj-a", None)];
        assert_eq!(
            resolve_browser_workspace_id(&workspaces, "ws-zombie", ""),
            (String::new(), false)
        );
        assert_eq!(
            resolve_browser_workspace_id(&workspaces, "ws-zombie", "/elsewhere"),
            (String::new(), false)
        );
    }

    #[test]
    fn browser_workspace_empty_id_uses_cwd_then_legacy() {
        let workspaces = vec![ws("ws-a", "/home/user/proj-a", None)];
        assert_eq!(
            resolve_browser_workspace_id(&workspaces, "", "/home/user/proj-a"),
            ("ws-a".to_string(), true)
        );
        assert_eq!(
            resolve_browser_workspace_id(&workspaces, "", ""),
            (String::new(), false)
        );
    }

    #[test]
    fn resolve_cwd_exact_match() {
        let workspaces = vec![ws("ws-a", "/home/user/proj-a", None), ws("ws-b", "/home/user/proj-b", None)];
        assert_eq!(
            resolve_workspace_id_by_cwd(&workspaces, "/home/user/proj-b"),
            Some("ws-b".to_string())
        );
    }

    #[test]
    fn resolve_cwd_subdirectory_match() {
        // A Bash subprocess spawned deep inside the workspace tree still
        // resolves to the workspace root.
        let workspaces = vec![ws("ws-a", "/home/user/proj-a", None)];
        assert_eq!(
            resolve_workspace_id_by_cwd(&workspaces, "/home/user/proj-a/src/nested/dir"),
            Some("ws-a".to_string())
        );
    }

    #[test]
    fn resolve_cwd_component_safe_no_sibling_prefix_match() {
        // "/a/b" must NOT match cwd "/a/bc" — the prefix has to land on a
        // path-component boundary.
        let workspaces = vec![ws("ws-a", "/a/b", None)];
        assert_eq!(resolve_workspace_id_by_cwd(&workspaces, "/a/bc"), None);
        assert_eq!(
            resolve_workspace_id_by_cwd(&workspaces, "/a/b/src"),
            Some("ws-a".to_string())
        );
    }

    #[test]
    fn resolve_cwd_longest_root_wins_for_nested_workspaces() {
        // A worktree checked out *under* another workspace must resolve to
        // the deepest (most specific) root, regardless of snapshot order.
        let outer = ws("ws-outer", "/home/user/repo", None);
        let inner = ws("ws-inner", "/home/user/repo/worktrees/feature", None);
        let cwd = "/home/user/repo/worktrees/feature/src";

        assert_eq!(
            resolve_workspace_id_by_cwd(&[outer.clone(), inner.clone()], cwd),
            Some("ws-inner".to_string())
        );
        // Order-independent: the deepest root still wins.
        assert_eq!(
            resolve_workspace_id_by_cwd(&[inner, outer], cwd),
            Some("ws-inner".to_string())
        );
    }

    #[test]
    fn resolve_cwd_matches_worktree_path() {
        // The `worktree_path` is a second candidate root — a worktree
        // whose live `cwd` differs from its checkout path still resolves.
        let workspaces = vec![ws("ws-a", "/home/user/repo", Some("/home/user/.codemux/worktrees/repo/feat"))];
        assert_eq!(
            resolve_workspace_id_by_cwd(&workspaces, "/home/user/.codemux/worktrees/repo/feat/pkg"),
            Some("ws-a".to_string())
        );
    }

    #[test]
    fn resolve_cwd_trailing_slashes_ignored() {
        let workspaces = vec![ws("ws-a", "/home/user/proj-a/", None)];
        assert_eq!(
            resolve_workspace_id_by_cwd(&workspaces, "/home/user/proj-a/"),
            Some("ws-a".to_string())
        );
        assert_eq!(
            resolve_workspace_id_by_cwd(&workspaces, "/home/user/proj-a/src/"),
            Some("ws-a".to_string())
        );
    }

    #[test]
    fn resolve_cwd_windows_backslash_subdirectory_match() {
        // Windows callers send backslash paths from `std::env::current_dir()`;
        // a subdir must still resolve (exact matches already work verbatim).
        let workspaces = vec![ws("ws-a", r"C:\Users\dev\proj", None)];
        assert_eq!(
            resolve_workspace_id_by_cwd(&workspaces, r"C:\Users\dev\proj\src"),
            Some("ws-a".to_string())
        );
        // Component boundary still enforced.
        assert_eq!(
            resolve_workspace_id_by_cwd(&workspaces, r"C:\Users\dev\projx"),
            None
        );
    }

    #[test]
    fn resolve_cwd_no_match_returns_none() {
        let workspaces = vec![ws("ws-a", "/home/user/proj-a", None)];
        assert_eq!(resolve_workspace_id_by_cwd(&workspaces, "/somewhere/else"), None);
    }

    #[test]
    fn resolve_cwd_empty_returns_none() {
        let workspaces = vec![ws("ws-a", "/home/user/proj-a", None)];
        assert_eq!(resolve_workspace_id_by_cwd(&workspaces, ""), None);
        // A cwd of only slashes normalizes to empty and must not match.
        assert_eq!(resolve_workspace_id_by_cwd(&workspaces, "/"), None);
    }

    /// Tiny echo handler used by the round-trip tests: reads one line at a
    /// time and writes it back unchanged. Mirrors the real `handle_client`
    /// signature so it exercises the same generic stream bounds.
    async fn echo_loop<S>(stream: S) -> std::io::Result<()>
    where
        S: AsyncRead + AsyncWrite + Unpin + Send,
    {
        let (reader, mut writer) = tokio::io::split(stream);
        let mut lines = BufReader::new(reader).lines();
        while let Some(line) = lines.next_line().await? {
            writer
                .write_all(format!("{line}\n").as_bytes())
                .await?;
        }
        Ok(())
    }

    #[test]
    fn test_control_socket_path_format() {
        // `control_socket_path()` should always return *some* path on a
        // properly-configured system, and that path should match the
        // platform-specific format documented in the header.
        let path = control_socket_path().expect("control_socket_path should return a value");
        let display = path.to_string_lossy().into_owned();

        let expected_suffix = format!("{SOCKET_BASENAME}.sock");

        #[cfg(unix)]
        {
            assert!(
                display.ends_with(&expected_suffix),
                "unix control path must end with {expected_suffix}, got {display:?}"
            );
        }

        #[cfg(windows)]
        {
            let expected_prefix = format!(r"\\.\pipe\{SOCKET_BASENAME}-");
            assert!(
                display.starts_with(&expected_prefix),
                "windows control path must start with {expected_prefix}, got {display:?}"
            );
        }
    }

    // ----- Cross-platform pipe path tests --------------------------------
    //
    // `build_pipe_path` is pure string manipulation and not cfg-gated, so
    // these tests run on every platform. They assert the sanitization
    // contract that `control_socket_path()` on Windows relies on — we
    // don't want to depend on the process-global `USERNAME` env var in
    // tests because parallel cargo test runs would race.

    #[test]
    fn test_named_pipe_path_format() {
        // Typical Windows username — already pipe-name-safe.
        let path = build_pipe_path("alice");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-alice"));
    }

    #[test]
    fn test_named_pipe_path_sanitization_spaces() {
        // Windows lets users have spaces in their account names
        // (e.g. "John Smith"). Spaces are invalid in pipe names —
        // must be replaced with underscores.
        let path = build_pipe_path("John Smith");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-John_Smith"));
    }

    #[test]
    fn test_named_pipe_path_sanitization_special_chars() {
        // Punctuation and separators that appear in real AD/domain
        // usernames (e.g. `DOMAIN\user`, `user@host`, `user.name`).
        // Every non-[A-Za-z0-9_-] char gets replaced with underscore.
        let path = build_pipe_path(r"DOMAIN\john.smith");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-DOMAIN_john_smith"));

        let path = build_pipe_path("user@host");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-user_host"));
    }

    #[test]
    fn test_named_pipe_path_sanitization_empty_or_whitespace() {
        // Empty USERNAME (unlikely but possible if env is stripped)
        // must fall back to "default" so the pipe still has a valid
        // non-empty user segment.
        let path = build_pipe_path("");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-default"));

        let path = build_pipe_path("   ");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-default"));

        let path = build_pipe_path("\t\n");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-default"));
    }

    #[test]
    fn test_named_pipe_path_preserves_underscores_and_dashes() {
        // These are the two punctuation characters explicitly allowed
        // by the sanitization rule — they should pass through unchanged.
        let path = build_pipe_path("test-user_42");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-test-user_42"));
    }

    #[test]
    fn test_named_pipe_path_sanitization_unicode() {
        // Windows allows Unicode usernames (CJK, accented Latin, etc.).
        // `char::is_alphanumeric` accepts Unicode letters, so these
        // characters pass through. If a future change needs to restrict
        // to ASCII, this test will fail and flag the break.
        let path = build_pipe_path("用户");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-用户"));

        let path = build_pipe_path("müller");
        let display = path.to_string_lossy().into_owned();
        assert_eq!(display, format!(r"\\.\pipe\{SOCKET_BASENAME}-müller"));
    }

    #[test]
    fn test_named_pipe_path_never_panics_on_pathological_input() {
        // Single call on a handful of pathological inputs — must not
        // panic and must produce a parsable pipe path. We don't assert
        // on the exact output; just that the function returns cleanly.
        let long_input = "a".repeat(1024);
        let pathological = [
            "\x00",
            "\x00\x01\x02",
            "////",
            "\\\\\\\\",
            long_input.as_str(),
        ];
        let expected_prefix = format!(r"\\.\pipe\{SOCKET_BASENAME}-");
        for input in pathological {
            let path = build_pipe_path(input);
            let display = path.to_string_lossy().into_owned();
            assert!(
                display.starts_with(&expected_prefix),
                "pipe path from pathological input {input:?} must start with {expected_prefix}, got {display:?}"
            );
        }
    }

    // ----- Unix-only tests ------------------------------------------------

    #[cfg(unix)]
    #[tokio::test]
    async fn test_unix_socket_round_trip() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("round-trip.sock");

        let listener = transport::bind(&path).expect("bind unix socket");
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            echo_loop(stream).await.expect("echo_loop");
        });

        // Give the listener a moment to be ready in the runtime.
        tokio::task::yield_now().await;

        let stream = transport::connect(&path).await.expect("connect client");
        let (reader, mut writer) = tokio::io::split(stream);
        writer.write_all(b"hello\n").await.unwrap();
        writer.shutdown().await.unwrap();

        let mut lines = BufReader::new(reader).lines();
        let response = lines.next_line().await.unwrap();
        assert_eq!(response.as_deref(), Some("hello"));

        server.abort();
    }

    #[cfg(unix)]
    #[test]
    fn test_liveness_probe_no_server_unix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("no-server.sock");
        assert!(
            !transport::sync_liveness_probe(&path),
            "probe should report no server at a nonexistent path"
        );
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn test_liveness_probe_with_server_unix() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("probe.sock");
        let listener = transport::bind(&path).expect("bind unix socket");

        // The probe is sync, so run it on a blocking task to avoid tying up
        // the current single-threaded runtime.
        let probe_path = path.clone();
        let probe = tokio::task::spawn_blocking(move || {
            transport::sync_liveness_probe(&probe_path)
        });

        // Accept exactly one connection (the probe) so the probe's connect
        // call succeeds and returns true.
        let accept_task = tokio::spawn(async move {
            let _ = listener.accept().await;
        });

        assert!(probe.await.unwrap(), "probe should detect the server");
        accept_task.abort();
    }

    #[cfg(unix)]
    #[test]
    fn control_probe_checks_the_kernel_peer_uid() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("probe-peer.sock");
        let _listener = std::os::unix::net::UnixListener::bind(&path).unwrap();
        let uid = unsafe { libc::geteuid() };
        assert!(transport::sync_liveness_probe_for_uid(&path, uid));
        assert!(!transport::sync_liveness_probe_for_uid(&path, uid.wrapping_add(1)));
    }

    #[cfg(unix)]
    fn private_control_test_dir() -> tempfile::TempDir {
        use std::os::unix::fs::PermissionsExt;

        tempfile::Builder::new()
            .permissions(fs::Permissions::from_mode(0o700))
            .tempdir()
            .unwrap()
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn control_bind_replaces_a_stale_socket_but_keeps_a_live_endpoint() {
        let dir = private_control_test_dir();
        let path = dir.path().join(format!("{SOCKET_BASENAME}.sock"));
        drop(std::os::unix::net::UnixListener::bind(&path).unwrap());

        let _listener = transport::bind(&path).expect("replace stale control socket");
        assert!(transport::sync_liveness_probe(&path));
        assert!(transport::bind(&path).is_err());
        assert!(transport::sync_liveness_probe(&path));
    }

    #[cfg(unix)]
    #[tokio::test]
    async fn control_bind_preserves_unexpected_entries() {
        use std::os::unix::fs::{symlink, FileTypeExt, PermissionsExt};

        let dir = private_control_test_dir();
        let filename = format!("{SOCKET_BASENAME}.sock");
        let path = dir.path().join(&filename);
        fs::write(&path, b"owned file").unwrap();
        assert!(transport::bind(&path).is_err());
        assert_eq!(fs::read(&path).unwrap(), b"owned file");

        let alias = dir.path().join("alias");
        fs::create_dir(&alias).unwrap();
        let alias_socket = alias.join(&filename);
        symlink(&path, &alias_socket).unwrap();
        assert!(transport::bind(&alias_socket).is_err());
        assert!(fs::symlink_metadata(&alias_socket).unwrap().is_symlink());
        assert_eq!(fs::read(&path).unwrap(), b"owned file");

        let unrelated = dir.path().join("other.sock");
        drop(std::os::unix::net::UnixListener::bind(&unrelated).unwrap());
        assert!(transport::bind(&unrelated).is_err());
        assert!(fs::symlink_metadata(&unrelated).unwrap().file_type().is_socket());

        let shared = dir.path().join("shared");
        fs::create_dir(&shared).unwrap();
        fs::set_permissions(&shared, fs::Permissions::from_mode(0o777)).unwrap();
        let shared_socket = shared.join(&filename);
        drop(std::os::unix::net::UnixListener::bind(&shared_socket).unwrap());
        assert!(transport::bind(&shared_socket).is_err());
        assert!(fs::symlink_metadata(&shared_socket).unwrap().file_type().is_socket());

        let target = dir.path().join("target");
        let nested = target.join("run");
        fs::create_dir_all(&nested).unwrap();
        let misleading = shared.join("alias");
        symlink(&target, &misleading).unwrap();
        assert!(transport::bind(&misleading.join("run").join(&filename)).is_err());
        assert!(!nested.join(filename).exists());
    }

    /// A pre-existing fallback directory must already be private. Use a
    /// temporary path because the usual fallback belongs to the running app.
    #[cfg(unix)]
    #[test]
    fn test_fallback_dir_permission_isolation() {
        use std::os::unix::fs::PermissionsExt;
        let tmp = tempfile::tempdir().unwrap();
        let fallback_dir = tmp.path().join("codemux-fake-uid");
        std::fs::create_dir(&fallback_dir).unwrap();
        std::fs::set_permissions(&fallback_dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        let meta = std::fs::metadata(&fallback_dir).unwrap();
        assert_eq!(meta.permissions().mode() & 0o777, 0o700);
        let uid = unsafe { libc::geteuid() };
        assert!(client_fallback_socket(fallback_dir.clone(), uid).is_some());
        fs::set_permissions(&fallback_dir, fs::Permissions::from_mode(0o755)).unwrap();
        assert!(client_fallback_socket(fallback_dir, uid).is_none());
    }

    // ----- Windows-only tests ---------------------------------------------

    #[cfg(windows)]
    fn random_pipe_path() -> PathBuf {
        // Use a per-test pipe name so parallel cargo test runs don't collide.
        let nanos = std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .unwrap()
            .as_nanos();
        PathBuf::from(format!(r"\\.\pipe\codemux-test-{}-{}", std::process::id(), nanos))
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn test_named_pipe_round_trip() {
        let path = random_pipe_path();

        let listener = transport::bind(&path).expect("bind named pipe");
        let server = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.expect("accept");
            echo_loop(stream).await.expect("echo_loop");
        });

        // Give the listener a moment to be ready.
        tokio::task::yield_now().await;

        let stream = transport::connect(&path).await.expect("connect client");
        let (reader, mut writer) = tokio::io::split(stream);
        writer.write_all(b"hello\n").await.unwrap();
        writer.shutdown().await.unwrap();

        let mut lines = BufReader::new(reader).lines();
        let response = lines.next_line().await.unwrap();
        assert_eq!(response.as_deref(), Some("hello"));

        server.abort();
    }

    // ── Owner access from a separate process, with and without the lock ──
    //
    // The worker is this test binary run again as another process. On
    // Windows it is started through a launcher that exits before the worker
    // connects, so its ancestry cannot be walked, as for a CLI whose
    // terminal or script has finished.

    /// A fresh endpoint path for one test.
    fn owner_test_endpoint(dir: &std::path::Path) -> PathBuf {
        #[cfg(windows)]
        { let _ = dir; random_pipe_path() }
        #[cfg(unix)]
        { dir.join("owner.sock") }
    }

    /// Start the `worker` test as a separate process and return its pid. The
    /// worker waits for the `go` file before it connects.
    fn launch_owner_worker(worker: &str, endpoint: &std::path::Path, dir: &std::path::Path) -> u32 {
        #[cfg(windows)]
        let pid = {
            let pid_path = dir.join("worker.pid");
            let status = std::process::Command::new("powershell")
                .args(["-NoProfile", "-NonInteractive", "-Command",
                    "$child = Start-Process -FilePath $env:CODEMUX_TEST_EXE -ArgumentList '--exact',$env:CODEMUX_TEST_WORKER,'--ignored','--nocapture' -PassThru -RedirectStandardOutput $env:CODEMUX_TEST_OUT -RedirectStandardError $env:CODEMUX_TEST_ERR; [System.IO.File]::WriteAllText($env:CODEMUX_TEST_PID_PATH, [string]$child.Id)"])
                .env("CODEMUX_TEST_EXE", std::env::current_exe().unwrap())
                .env("CODEMUX_TEST_WORKER", worker)
                .env("CODEMUX_TEST_CONTROL_PIPE", endpoint)
                .env("CODEMUX_TEST_GO", dir.join("go"))
                .env("CODEMUX_TEST_PID_PATH", &pid_path)
                .env("CODEMUX_TEST_OUT", dir.join("out.txt"))
                .env("CODEMUX_TEST_ERR", dir.join("err.txt"))
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .status()
                .expect("run the launcher");
            assert!(status.success(), "launcher failed");
            // The launcher has exited by now.
            std::fs::read_to_string(&pid_path).unwrap().trim().parse().unwrap()
        };
        #[cfg(unix)]
        let pid = std::process::Command::new(std::env::current_exe().unwrap())
            .args(["--exact", worker, "--ignored", "--nocapture"])
            .env("CODEMUX_TEST_CONTROL_PIPE", endpoint)
            .env("CODEMUX_TEST_GO", dir.join("go"))
            .stdin(std::process::Stdio::null())
            .stdout(std::fs::File::create(dir.join("out.txt")).unwrap())
            .stderr(std::fs::File::create(dir.join("err.txt")).unwrap())
            .spawn()
            .expect("start the worker")
            .id();
        std::fs::write(dir.join("go"), "").unwrap();
        pid
    }

    /// Serve the worker's one connection and wait for its verdict.
    async fn serve_owner_worker(worker: &str) -> tauri::App<tauri::test::MockRuntime> {
        let dir = tempfile::tempdir().unwrap();
        let endpoint = owner_test_endpoint(dir.path());
        let listener = transport::bind(&endpoint).expect("bind the control endpoint");
        let worker_pid = launch_owner_worker(worker, &endpoint, dir.path());
        let (stream, peer_pid) = tokio::time::timeout(std::time::Duration::from_secs(30), listener.accept())
            .await.expect("client connected in time").expect("accept the client");
        assert_eq!(peer_pid, Some(worker_pid), "the endpoint must report the external client's kernel PID");

        let app = operation_app();
        app.manage(crate::web_remote::WebRemoteState::default());
        let served = tokio::spawn(handle_client(app.handle().clone(), stream, peer_pid));
        assert_eq!(tokio::time::timeout(std::time::Duration::from_secs(60), served).await.unwrap().unwrap(), Ok(()));
        let out = dir.path().join("out.txt");
        let err = || std::fs::read_to_string(dir.path().join("err.txt")).unwrap_or_default();
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        let verdict = loop {
            let text = std::fs::read_to_string(&out).unwrap_or_default();
            // The summary line ends with the run time; until then the worker
            // may still be writing it.
            if text.lines().any(|line| line.starts_with("test result:") && line.contains(" finished in ")) { break text; }
            assert!(std::time::Instant::now() < deadline, "worker never finished:\n{text}\n{}", err());
            tokio::time::sleep(std::time::Duration::from_millis(100)).await;
        };
        assert!(verdict.contains("1 passed"), "worker failed:\n{verdict}\n{}", err());
        app
    }

    /// The worker side: wait for the go-ahead, then connect.
    fn owner_worker_connection() -> (tokio::runtime::Runtime, Connection) {
        let go = PathBuf::from(std::env::var_os("CODEMUX_TEST_GO").expect("go file"));
        let deadline = std::time::Instant::now() + std::time::Duration::from_secs(30);
        while !go.exists() {
            assert!(std::time::Instant::now() < deadline, "never told to connect");
            std::thread::sleep(std::time::Duration::from_millis(20));
        }
        let path = PathBuf::from(std::env::var_os("CODEMUX_TEST_CONTROL_PIPE").expect("endpoint path"));
        let runtime = tokio::runtime::Builder::new_current_thread().enable_all().build().unwrap();
        let connection = runtime.block_on(Connection::open(&[path])).expect("connect to the endpoint");
        (runtime, connection)
    }

    fn envelope(command: &str, params: Value, proof: Option<&str>) -> ControlEnvelope {
        ControlEnvelope {
            request: request(command, params),
            client: None,
            owner_proof: proof.map(|proof| crate::owner_auth::OwnerProof::new(proof.into())),
        }
    }

    /// An admin request got past the access gate (its handler may still fail
    /// on this test app's missing state).
    fn admitted(response: &ControlResponse) -> bool {
        ["access_denied", "admin_refused", "owner_proof_required", "owner_proof_rejected"]
            .iter()
            .all(|code| !refused_with(response, code))
    }

    #[test]
    #[ignore = "only run as a child of separate_cli_owner_writes_and_administers_with_the_lock_off"]
    fn unlocked_owner_worker() {
        let (runtime, mut connection) = owner_worker_connection();
        runtime.block_on(async {
            let read = connection.exchange(&envelope("status", serde_json::json!({}), None)).await.unwrap();
            assert!(read.ok, "{:?}", read.error);
            let write = connection.exchange(&envelope("notify", serde_json::json!({"message":"from my terminal"}), None)).await.unwrap();
            assert!(write.ok, "the owner's own CLI can write: {:?}", write.error);
            let status = connection.exchange(&envelope("owner_lock_status", serde_json::json!({}), None)).await.unwrap();
            assert_eq!(status.data, Some(serde_json::json!({"enabled": false, "caller": "owner"})), "{:?}", status.error);
            let clear = connection.exchange(&envelope("owner_lock_clear", serde_json::json!({}), None)).await.unwrap();
            assert!(clear.ok, "the owner's own CLI can administer: {:?}", clear.error);
            let pair = connection.exchange(&envelope("web_remote_pair", serde_json::json!({}), None)).await.unwrap();
            assert!(admitted(&pair), "pairing passes the owner gate: {:?}", pair.error);
        });
    }

    /// With the owner lock off (the default), a separate CLI is the owner, as
    /// it was before the lock existed. On Windows its launcher has exited.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn separate_cli_owner_writes_and_administers_with_the_lock_off() {
        if crate::test_isolation::isolated("control::tests::separate_cli_owner_writes_and_administers_with_the_lock_off") {
            return;
        }
        let app = serve_owner_worker("control::tests::unlocked_owner_worker").await;
        assert_eq!(app.state::<AppStateStore>().snapshot().notifications.len(), 1, "the owner's write landed");
    }

    #[test]
    #[ignore = "only run as a child of separate_cli_needs_the_passphrase_with_the_lock_on"]
    fn locked_owner_worker() {
        const RIGHT: &str = "correct horse battery";
        let (runtime, mut connection) = owner_worker_connection();
        runtime.block_on(async {
            let read = connection.exchange(&envelope("status", serde_json::json!({}), None)).await.unwrap();
            assert!(read.ok, "reads need no passphrase: {:?}", read.error);
            let standing = connection.exchange(&envelope("owner_lock_status", serde_json::json!({}), None)).await.unwrap();
            assert_eq!(standing.data, Some(serde_json::json!({"enabled": true, "caller": "needs_passphrase"})), "{:?}", standing.error);
            let write = connection.exchange(&envelope("notify", serde_json::json!({"message":"must not appear"}), None)).await.unwrap();
            assert!(refused_with(&write, "owner_proof_required"), "{:?}", write.error);
            let admin = connection.exchange(&envelope("web_remote_pair", serde_json::json!({}), None)).await.unwrap();
            assert!(refused_with(&admin, "owner_proof_required"), "{:?}", admin.error);
            let wrong = connection.exchange(&envelope("notify", serde_json::json!({"message":"must not appear"}), Some("wrong horse battery"))).await.unwrap();
            assert!(refused_with(&wrong, "owner_proof_rejected"), "{:?}", wrong.error);
            let write = connection.exchange(&envelope("notify", serde_json::json!({"message":"proven"}), Some(RIGHT))).await.unwrap();
            assert!(write.ok, "a proven write: {:?}", write.error);
            let pair = connection.exchange(&envelope("web_remote_pair", serde_json::json!({}), Some(RIGHT))).await.unwrap();
            assert!(admitted(&pair), "a proven admin request passes the gate: {:?}", pair.error);
            let after = connection.exchange(&envelope("notify", serde_json::json!({"message":"must not appear"}), None)).await.unwrap();
            assert!(refused_with(&after, "owner_proof_required"), "a proof covers one request only: {:?}", after.error);
            let clear = connection.exchange(&envelope("owner_lock_clear", serde_json::json!({}), Some(RIGHT))).await.unwrap();
            assert!(clear.ok, "a proven owner turns the lock off: {:?}", clear.error);
            let write = connection.exchange(&envelope("notify", serde_json::json!({"message":"unlocked"}), None)).await.unwrap();
            assert!(write.ok, "with the lock off again no passphrase is needed: {:?}", write.error);
        });
    }

    /// With the owner lock on, the same separate CLI can read, is asked for
    /// the passphrase for writes and Admin, and gets owner access for one
    /// request with the right one. On Windows its launcher has exited.
    #[tokio::test(flavor = "multi_thread", worker_threads = 2)]
    async fn separate_cli_needs_the_passphrase_with_the_lock_on() {
        if crate::test_isolation::isolated("control::tests::separate_cli_needs_the_passphrase_with_the_lock_on") {
            return;
        }
        crate::owner_auth::test_lock_with("correct horse battery");
        let app = serve_owner_worker("control::tests::locked_owner_worker").await;
        let notes = app.state::<AppStateStore>().snapshot().notifications;
        assert_eq!(notes.len(), 2, "only the proven and the unlocked writes landed");
        assert!(!crate::owner_auth::lock_enabled());
    }

    #[cfg(windows)]
    #[test]
    fn test_liveness_probe_no_server_windows() {
        let path = random_pipe_path();
        assert!(
            !transport::sync_liveness_probe(&path),
            "probe should report no server on an unbound named pipe"
        );
    }

    #[cfg(windows)]
    #[tokio::test]
    async fn test_liveness_probe_with_server_windows() {
        let path = random_pipe_path();
        let listener = transport::bind(&path).expect("bind named pipe");

        let probe_path = path.clone();
        let probe = tokio::task::spawn_blocking(move || {
            transport::sync_liveness_probe(&probe_path)
        });

        let accept_task = tokio::spawn(async move {
            let _ = listener.accept().await;
        });

        assert!(probe.await.unwrap(), "probe should detect the server");
        accept_task.abort();
    }
}
