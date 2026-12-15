//! The control socket end to end through the built `codemux` binary: it tells
//! the owner from processes Codemux started for agents, `codemux mcp` carries
//! a client's name and access, the legacy workspace commands keep their
//! shapes, and the optional owner lock makes separate processes prove the
//! owner passphrase before they change anything.
//!
//! Each test runs its own `codemux serve` child in a throwaway home with its
//! own `XDG_RUNTIME_DIR`, and drives it with the `codemux` CLI. Every child
//! starts from a cleared environment plus an allow-list, so neither a
//! developer's running app nor the agent identity of a chat this suite runs
//! under can leak in.

#![cfg(unix)]

use serde_json::{json, Value};
use std::io::{BufRead, BufReader, Read, Write};
use std::os::unix::fs::{FileTypeExt, PermissionsExt};
use std::os::unix::net::{UnixListener, UnixStream};
use std::path::Path;
use std::process::{Child, ChildStdin, Command, Stdio};
use std::sync::{mpsc, Arc, Mutex};
use std::time::{Duration, Instant};

const CODEMUX: &str = env!("CARGO_BIN_EXE_codemux");
const SOCKET: &str = if cfg!(debug_assertions) { "codemux-dev.sock" } else { "codemux.sock" };
const AGENT_PROCESS: &str = "CODEMUX_AGENT_PROCESS";
const PROVIDER_ORIGIN: &str = "CODEMUX_MCP_PROVIDER_ORIGIN";
const IDENTITY_VARS: [&str; 4] =
    [AGENT_PROCESS, "CODEMUX_MCP_GATEWAY_URL", "CODEMUX_MCP_GATEWAY_TOKEN", PROVIDER_ORIGIN];

/// A `codemux serve` child, stopped (SIGTERM, then kill) when dropped.
struct Serve {
    child: Child,
    root: tempfile::TempDir,
}

fn isolate(cmd: &mut Command, root: &Path) {
    cmd.env_clear().current_dir(root);
    cmd.env("HOME", root).env("PATH", "/usr/bin:/bin").env("LANG", "C.UTF-8");
    for (key, sub) in [
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "data"),
        ("XDG_STATE_HOME", "state"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_RUNTIME_DIR", "run"),
    ] {
        let dir = root.join(sub);
        std::fs::create_dir_all(&dir).unwrap();
        if key == "XDG_RUNTIME_DIR" {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
        }
        cmd.env(key, dir);
    }
}

impl Serve {
    fn start(env: &[(&str, &str)]) -> Self {
        Self::start_in(tempfile::tempdir().unwrap(), env)
    }

    fn start_locked(passphrase: &str) -> Self {
        let root = tempfile::tempdir().unwrap();
        write_owner_lock(root.path(), passphrase);
        Self::start_in(root, &[])
    }

    fn start_in(root: tempfile::TempDir, env: &[(&str, &str)]) -> Self {
        let log = std::fs::File::create(root.path().join("serve.log")).unwrap();
        let mut cmd = Command::new(CODEMUX);
        isolate(&mut cmd, root.path());
        cmd.env("CODEMUX_DISABLE_PTY_DAEMON", "1")
            .env("CODEMUX_API_URL", "http://127.0.0.1:1")
            .env("SHELL", "/bin/sh")
            .envs(env.iter().copied())
            .args(["serve", "--scope", "loopback", "--port", "0"])
            .stdin(Stdio::null())
            .stdout(log.try_clone().unwrap())
            .stderr(log);
        let mut serve = Self { child: cmd.spawn().unwrap(), root };
        serve.wait_ready();
        serve
    }

    fn socket(&self) -> std::path::PathBuf {
        self.root.path().join("run").join(SOCKET)
    }

    fn cli(&self, args: &[&str], env: &[(&str, &str)]) -> std::process::Output {
        let mut cmd = Command::new(CODEMUX);
        isolate(&mut cmd, self.root.path());
        cmd.envs(env.iter().copied()).args(args).stdin(Stdio::null()).output().unwrap()
    }

    fn raw(&self, command: &str, params: Value, proof: Option<&str>, agent: Option<&str>) -> Value {
        let mut line = json!({"command": command, "params": params});
        if let Some(proof) = proof {
            line["owner_proof"] = json!(proof);
        }
        if let Some(kind) = agent {
            line["client"] = json!({"agent": {"kind": kind}});
        }
        let mut stream = UnixStream::connect(self.socket()).unwrap();
        stream.set_read_timeout(Some(Duration::from_secs(60))).unwrap();
        writeln!(stream, "{line}").unwrap();
        let mut reply = String::new();
        BufReader::new(stream).read_line(&mut reply).unwrap();
        serde_json::from_str(&reply).unwrap_or_else(|_| panic!("`{command}` replied {reply:?}:\n{}", self.log()))
    }

    fn log(&self) -> String {
        std::fs::read_to_string(self.root.path().join("serve.log")).unwrap_or_default()
    }

    fn wait_ready(&mut self) {
        let deadline = Instant::now() + Duration::from_secs(120);
        loop {
            if let Some(status) = self.child.try_wait().unwrap() {
                panic!("codemux serve exited early ({status}):\n{}", self.log());
            }
            if self.try_json("status", "{}", &[]).is_some_and(|reply| reply["ok"] == true) {
                let socket = self.socket();
                assert!(
                    std::fs::symlink_metadata(&socket).is_ok_and(|meta| meta.file_type().is_socket()),
                    "serve answered outside its private runtime dir: {socket:?}"
                );
                return;
            }
            assert!(Instant::now() < deadline, "codemux serve never answered on its socket:\n{}", self.log());
            std::thread::sleep(Duration::from_millis(200));
        }
    }

    fn try_json(&self, command: &str, params: &str, env: &[(&str, &str)]) -> Option<Value> {
        let mut cmd = Command::new(CODEMUX);
        isolate(&mut cmd, self.root.path());
        let output = cmd.envs(env.iter().copied()).args(["json", command, params]).output().unwrap();
        serde_json::from_slice(&output.stdout).ok()
    }

    fn json(&self, command: &str, params: &str, env: &[(&str, &str)]) -> Value {
        self.try_json(command, params, env)
            .unwrap_or_else(|| panic!("`codemux json {command}` printed no reply:\n{}", self.log()))
    }

    fn json_within(&self, command: &str, params: &str, limit: Duration) -> Value {
        let out = self.root.path().join(format!("{command}.reply"));
        let mut cmd = Command::new(CODEMUX);
        isolate(&mut cmd, self.root.path());
        let stdout = std::fs::File::create(&out).unwrap();
        let mut child = cmd.args(["json", command, params]).stdout(stdout).spawn().unwrap();
        let deadline = Instant::now() + limit;
        while child.try_wait().unwrap().is_none() {
            if Instant::now() > deadline {
                let _ = child.kill();
                let _ = child.wait();
                panic!("`codemux json {command}` got no reply within {limit:?}:\n{}", self.log());
            }
            std::thread::sleep(Duration::from_millis(100));
        }
        let reply = std::fs::read_to_string(&out).unwrap();
        serde_json::from_str(&reply).unwrap_or_else(|_| panic!("`codemux json {command}` printed {reply:?}:\n{}", self.log()))
    }

    fn save_project_scripts(&self, project: &Path, mut scripts: Value) {
        use std::os::unix::fs::MetadataExt;

        let project = dunce::canonicalize(project).unwrap();
        let directory = std::fs::metadata(&project).unwrap();
        scripts["reviewed_directory"] = json!({
            "device": directory.dev(),
            "inode": directory.ino(),
            "created": directory.created().ok()
                .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok()),
        });
        let db_path = self.root.path().join("config").join(codemux_lib::APP_DIR_NAME).join("codemux.db");
        let db = rusqlite::Connection::open(db_path).unwrap();
        db.busy_timeout(Duration::from_secs(5)).unwrap();
        db.execute(
            "INSERT INTO settings (user_id, key, value) VALUES ('local', ?1, ?2)
             ON CONFLICT(user_id, key) DO UPDATE SET value = excluded.value",
            rusqlite::params![format!("project.scripts:{}", project.display()), scripts.to_string()],
        ).unwrap();
    }

    fn stop(&mut self) {
        if self.child.try_wait().ok().flatten().is_some() {
            return;
        }
        unsafe { libc::kill(self.child.id() as i32, libc::SIGTERM) };
        let deadline = Instant::now() + Duration::from_secs(10);
        while Instant::now() < deadline {
            if self.child.try_wait().ok().flatten().is_some() {
                return;
            }
            std::thread::sleep(Duration::from_millis(50));
        }
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

impl Drop for Serve {
    fn drop(&mut self) {
        self.stop();
    }
}

struct Mcp {
    child: Child,
    stdin: ChildStdin,
    lines: mpsc::Receiver<String>,
    next_id: u64,
    log: std::path::PathBuf,
}

impl Mcp {
    fn start(serve: &Serve, args: &[&str]) -> Self {
        let log = serve.root.path().join(format!("mcp-{}.log", args.join("_")));
        let mut cmd = Command::new(CODEMUX);
        isolate(&mut cmd, serve.root.path());
        let mut child = cmd
            .arg("mcp")
            .args(args)
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .stderr(std::fs::File::create(&log).unwrap())
            .spawn()
            .unwrap();
        let stdout = child.stdout.take().unwrap();
        let (tx, lines) = mpsc::channel();
        std::thread::spawn(move || {
            for line in BufReader::new(stdout).lines().map_while(Result::ok) {
                if tx.send(line).is_err() {
                    break;
                }
            }
        });
        let stdin = child.stdin.take().unwrap();
        let mut mcp = Self { child, stdin, lines, next_id: 0, log };
        let init = mcp.request(
            "initialize",
            json!({"protocolVersion": "2025-11-25", "capabilities": {}, "clientInfo": {"name": "ignored", "version": "1"}}),
        );
        assert!(init["result"]["protocolVersion"].is_string(), "{init}");
        mcp
    }

    fn request(&mut self, method: &str, params: Value) -> Value {
        self.next_id += 1;
        let message = json!({"jsonrpc": "2.0", "id": self.next_id, "method": method, "params": params});
        let sent = writeln!(self.stdin, "{message}").and_then(|()| self.stdin.flush());
        let line = sent.ok().and_then(|()| self.lines.recv_timeout(Duration::from_secs(30)).ok()).unwrap_or_else(|| {
            panic!("codemux mcp gave no reply to {method}:\n{}", std::fs::read_to_string(&self.log).unwrap_or_default())
        });
        let reply: Value = serde_json::from_str(&line).unwrap();
        assert_eq!(reply["id"], self.next_id, "{reply}");
        reply
    }

    fn tool_names(&mut self) -> Vec<String> {
        let listed = self.request("tools/list", json!({}));
        listed["result"]["tools"].as_array().unwrap().iter().map(|tool| tool["name"].as_str().unwrap().to_owned()).collect()
    }

    fn call(&mut self, name: &str, arguments: Value) -> Value {
        self.request("tools/call", json!({"name": name, "arguments": arguments}))["result"].clone()
    }

    fn call_in(&mut self, workspace: &str, name: &str, arguments: Value) -> Value {
        let meta = json!({"codemux/workspace_id": workspace});
        self.request("tools/call", json!({"name": name, "arguments": arguments, "_meta": meta}))["result"].clone()
    }
}

impl Drop for Mcp {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

fn error_code(reply: &Value) -> &str {
    reply["error"].as_str().and_then(|error| error.split(':').next()).unwrap_or("")
}

#[test]
fn agent_marked_cli_is_refused_admin_but_owner_is_not() {
    let serve = Serve::start(&[]);
    let marker = [(AGENT_PROCESS, "1")];

    let refused = serve.json("agent_connector_status", "{}", &marker);
    assert_eq!(refused["ok"], false, "{refused}");
    assert_eq!(error_code(&refused), "admin_refused", "{refused}");
    assert_eq!(refused["protocol_version"], 2);

    let terminal_agent = serve.json("web_remote_pair", r#"{"name":"phone"}"#, &[(AGENT_PROCESS, "terminal")]);
    assert_eq!(error_code(&terminal_agent), "admin_refused", "a terminal agent uses the current marker: {terminal_agent}");

    let legacy = serve.json("agent_connector_status", "{}", &[(PROVIDER_ORIGIN, "1")]);
    assert_eq!(legacy["ok"], true, "the retired MCP marker does not identify a CLI agent: {legacy}");

    let owner = serve.json("agent_connector_status", "{}", &[]);
    assert_eq!(owner["ok"], true, "{owner}");

    let status = serve.json("status", "{}", &marker);
    assert_eq!(status["ok"], true, "agents keep read commands: {status}");
    let notify = serve.json("notify", r#"{"message":"from an agent"}"#, &marker);
    assert_eq!(notify["ok"], true, "agents keep write commands: {notify}");

    let native = serve.json("thread_list", r#"{"workspace_id":"none"}"#, &marker);
    assert_eq!(error_code(&native), "agent_identity_required", "{native}");
}

#[test]
fn pty_shell_is_the_owner() {
    let serve = Serve::start(&[
        (AGENT_PROCESS, "1"),
        (PROVIDER_ORIGIN, "1"),
        ("CODEMUX_MCP_GATEWAY_URL", "http://127.0.0.1:1/mcp"),
        ("CODEMUX_MCP_GATEWAY_TOKEN", "inherited"),
    ]);
    let root = serve.root.path();
    let project = root.join("project");
    std::fs::create_dir_all(&project).unwrap();
    let created = serve.json("create_workspace", &json!({ "path": project }).to_string(), &[]);
    assert_eq!(created["ok"], true, "{created}");

    let (env_dump, out) = (root.join("env.txt"), root.join("out.json"));
    let line = format!(
        "env > '{env}'; '{CODEMUX}' json agent_connector_status '{{}}' > '{out}.part' && mv '{out}.part' '{out}'\n",
        env = env_dump.display(),
        out = out.display(),
    );
    let params = json!({ "data": line }).to_string();
    let deadline = Instant::now() + Duration::from_secs(60);
    loop {
        let written = serve.json("write_terminal", &params, &[]);
        if written["ok"] == true {
            break;
        }
        assert!(Instant::now() < deadline, "the terminal never accepted input: {written}\n{}", serve.log());
        std::thread::sleep(Duration::from_millis(200));
    }
    while !out.exists() {
        assert!(Instant::now() < deadline, "the terminal never ran the command:\n{}", serve.log());
        std::thread::sleep(Duration::from_millis(100));
    }

    let reply: Value = serde_json::from_str(&std::fs::read_to_string(&out).unwrap()).unwrap();
    assert_eq!(reply["ok"], true, "a user's terminal is the owner: {reply}");
    let env = std::fs::read_to_string(&env_dump).unwrap();
    for key in IDENTITY_VARS {
        assert!(!env.lines().any(|line| line.starts_with(&format!("{key}="))), "{key} reached the terminal");
    }
    assert!(env.contains("CODEMUX_SESSION_ID="), "the dump is the terminal's env");
}

#[test]
fn setup_scripts_are_agent_processes() {
    let serve = Serve::start(&[]);
    let root = serve.root.path();
    for (name, env) in [("owner", &[][..]), ("agent", &[(AGENT_PROCESS, "1")][..])] {
        let project = root.join(name);
        std::fs::create_dir_all(project.join(".codemux")).unwrap();
        let file = |suffix: &str| root.join(format!("{name}.{suffix}"));
        let (env_dump, marked, unmarked, done) = (file("env"), file("marked.json"), file("unmarked.json"), file("done"));
        let script = format!(
            "env > '{env}'; '{CODEMUX}' json agent_connector_status '{{}}' > '{marked}'; \
             env -u {AGENT_PROCESS} '{CODEMUX}' json agent_connector_status '{{}}' > '{unmarked}'; touch '{done}'",
            env = env_dump.display(),
            marked = marked.display(),
            unmarked = unmarked.display(),
            done = done.display(),
        );
        serve.save_project_scripts(&project, json!({ "setup": [script] }));
        let rejected = file("repository-setup");
        let repository = json!({ "setup": [format!("touch '{}'", rejected.display())] });
        std::fs::write(project.join(".codemux/config.json"), repository.to_string()).unwrap();

        let created = serve.json("create_workspace", &json!({ "path": project }).to_string(), env);
        assert_eq!(created["ok"], true, "{name}: {created}");
        let deadline = Instant::now() + Duration::from_secs(60);
        while !done.exists() {
            assert!(Instant::now() < deadline, "{name}: the setup script never finished:\n{}", serve.log());
            std::thread::sleep(Duration::from_millis(100));
        }
        let reply = |file: &Path| -> Value { serde_json::from_str(&std::fs::read_to_string(file).unwrap()).unwrap() };
        let marked = reply(&marked);
        assert_eq!(error_code(&marked), "admin_refused", "{name}: a setup script is an agent: {marked}");
        if cfg!(target_os = "linux") {
            let unmarked = reply(&unmarked);
            assert_eq!(error_code(&unmarked), "admin_refused", "{name}: ancestry marks it too: {unmarked}");
        }
        let env = std::fs::read_to_string(&env_dump).unwrap();
        assert!(env.lines().any(|line| line == format!("{AGENT_PROCESS}=setup-script")), "{name}: {env}");
        assert!(!rejected.exists(), "repository commands must wait for explicit setup");
    }
    let owner = serve.json("agent_connector_status", "{}", &[]);
    assert_eq!(owner["ok"], true, "the owner keeps admin commands: {owner}");
}

#[test]
fn socket_setup_and_teardown_scripts_can_call_codemux_back() {
    let serve = Serve::start(&[]);
    let root = serve.root.path();
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-b", "trunk"]);
    git(&repo, &["commit", "--allow-empty", "-m", "first"]);
    let params = json!({ "repo_path": repo, "branch": "feat", "layout": "empty" });
    let created = serve.json("create_worktree_workspace", &params.to_string(), &[]);
    assert_eq!(created["ok"], true, "{created}");
    let id = created["data"]["workspace_id"].as_str().unwrap().to_owned();

    let reply_file = |phase: &str| root.join(format!("{phase}.json"));
    let script = |phase: &str| {
        format!("'{CODEMUX}' json agent_connector_status '{{}}' > '{}' || true", reply_file(phase).display())
    };
    serve.save_project_scripts(&repo, json!({
        "setup": [script("setup")],
        "teardown": [script("teardown")],
    }));
    let reply = |phase: &str| -> Value {
        serde_json::from_str(&std::fs::read_to_string(reply_file(phase)).unwrap()).unwrap()
    };

    let limit = Duration::from_secs(60);
    let rerun = serve.json_within("rerun_setup", &json!({ "workspace_id": id }).to_string(), limit);
    assert_eq!(rerun["data"]["status"], "complete", "{rerun}");
    let setup = reply("setup");
    assert_eq!(error_code(&setup), "admin_refused", "the setup script was answered as an agent: {setup}");

    let closed = serve.json_within("close_workspace", &json!({ "workspace_id": id }).to_string(), limit);
    assert_eq!(closed["data"]["closed"], true, "{closed}");
    let teardown = reply("teardown");
    assert_eq!(error_code(&teardown), "admin_refused", "the teardown script was answered as an agent: {teardown}");
}

#[test]
fn mcp_supervised_client_sees_no_admin_tools_and_is_refused_them() {
    let serve = Serve::start(&[]);
    let mut supervised = Mcp::start(&serve, &["--client", "integration-bot", "--access", "supervised"]);
    let names = supervised.tool_names();
    for hidden in ["automation_create", "terminal_write", "preset_apply", "workspace_create", "worktree_create", "workspace_unarchive"] {
        assert!(!names.iter().any(|name| name == hidden), "supervised lists {hidden}: {names:?}");
    }
    for shown in ["thread_launch", "thread_wait", "notify", "git_commit", "workspace_list"] {
        assert!(names.iter().any(|name| name == shown), "supervised lacks {shown}: {names:?}");
    }
    let refused = supervised.call("automation_create", json!({"name": "n", "prompt": "p", "schedule": "0 * * * *"}));
    assert_eq!(refused["isError"], true, "{refused}");
    assert!(refused["content"][0]["text"].as_str().unwrap().starts_with("access_denied: "), "{refused}");
    let listed = supervised.call("thread_list", json!({"workspace_id": "none"}));
    assert_eq!(listed["isError"], true, "{listed}");
    assert_eq!(listed["structuredContent"]["error"]["code"], "workspace_not_found", "{listed}");
    let automations = serve.json("automation_list", "{}", &[]);
    assert_eq!(automations["data"], json!([]), "nothing was created: {automations}");

    let mut read_only = Mcp::start(&serve, &["--client", "integration-bot", "--access", "read-only"]);
    let listed = read_only.request("tools/list", json!({}));
    for tool in listed["result"]["tools"].as_array().unwrap() {
        let name = tool["name"].as_str().unwrap();
        let reads = match tool.get("annotations") {
            Some(annotations) => annotations["readOnlyHint"] == true,
            None => codemux_lib::control_identity::mcp_tool_access(name, &json!({}))
                == Some(codemux_lib::agent_control::Access::Read),
        };
        assert!(reads, "read-only lists {name}");
    }
    let refused = read_only.call("notify", json!({"message": "x"}));
    assert!(refused["content"][0]["text"].as_str().unwrap().starts_with("access_denied: "), "{refused}");
    let send = json!({"workspace_id": "none", "thread_id": "t", "client_request_id": "k", "message": "x"});
    let denied = read_only.call("thread_send", send.clone());
    assert_eq!(denied["isError"], true, "{denied}");
    assert_eq!(denied["structuredContent"]["error"]["code"], "access_denied", "{denied}");
    let reached = supervised.call("thread_send", send);
    assert_eq!(reached["structuredContent"]["error"]["code"], "workspace_not_found", "{reached}");
}

/// The legacy git tools run inside `codemux mcp`, so no gate in the app sees
/// their arguments. A file name must stay a path: as a git option,
/// `--output=<file>` made `git diff` write that file through a read-only
/// connection.
#[test]
fn mcp_git_tools_take_file_names_as_paths() {
    let serve = Serve::start(&[]);
    let root = serve.root.path();
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-b", "trunk"]);
    git(&repo, &["config", "user.name", "Codemux test"]);
    git(&repo, &["config", "user.email", "test@example.invalid"]);
    std::fs::write(repo.join("tracked"), "one\n").unwrap();
    git(&repo, &["add", "tracked"]);
    git(&repo, &["commit", "-m", "first"]);
    std::fs::write(repo.join("tracked"), "two\n").unwrap();
    let created = serve.json("create_workspace", &json!({ "path": repo }).to_string(), &[]);
    assert_eq!(created["ok"], true, "{created}");
    let id = created["data"]["workspace_id"].as_str().unwrap().to_owned();

    let (kept, fresh) = (root.join("kept.txt"), root.join("fresh.txt"));
    std::fs::write(&kept, "keep\n").unwrap();
    let mut read_only = Mcp::start(&serve, &["--client", "integration-bot", "--access", "read-only"]);
    for target in [&kept, &fresh] {
        let file = format!("--output={}", target.display());
        let reply = read_only.call_in(&id, "git_diff", json!({ "file": file }));
        assert_ne!(reply["isError"], true, "{reply}");
        assert_eq!(reply["content"][0]["text"], "", "no file has that name: {reply}");
    }
    assert_eq!(std::fs::read_to_string(&kept).unwrap(), "keep\n", "git_diff overwrote a file");
    assert!(!fresh.exists(), "git_diff created a file");
    let diff = read_only.call_in(&id, "git_diff", json!({ "file": "tracked" }));
    assert!(diff["content"][0]["text"].as_str().unwrap().contains("+two"), "{diff}");

    std::fs::write(repo.join("untracked"), "new\n").unwrap();
    let mut supervised = Mcp::start(&serve, &["--client", "integration-bot", "--access", "supervised"]);
    let staged = supervised.call_in(&id, "git_stage", json!({ "file": "--all" }));
    assert_eq!(staged["isError"], true, "no file has that name: {staged}");
    assert_eq!(git(&repo, &["diff", "--cached", "--name-only"]), "", "nothing was staged");
    let staged = supervised.call_in(&id, "git_stage", json!({ "file": "tracked" }));
    assert_ne!(staged["isError"], true, "{staged}");
    assert_eq!(git(&repo, &["diff", "--cached", "--name-only"]), "tracked");
    let committed = supervised.call_in(&id, "git_commit", json!({ "message": "--amend" }));
    assert_ne!(committed["isError"], true, "{committed}");
    assert_eq!(git(&repo, &["log", "--format=%s"]), "--amend\nfirst", "a new commit, not an amended one");
}

#[test]
fn mcp_git_tools_use_launch_directory_only_without_a_workspace() {
    let serve = Serve::start(&[]);
    let cwd = serve.root.path();
    git(cwd, &["init"]);
    let file = cwd.join("local.txt");
    std::fs::write(&file, "original\n").unwrap();
    git(cwd, &["add", "local.txt"]);
    std::fs::write(&file, "edited in launch directory\n").unwrap();
    let mut mcp = Mcp::start(&serve, &["--client", "integration-bot", "--access", "read-only"]);

    let args = json!({ "file": "local.txt" });
    let missing = mcp.call_in("closed-workspace", "git_diff", args.clone());
    assert_eq!(missing["isError"], true, "{missing}");
    assert!(missing["content"][0]["text"].as_str().unwrap().contains("closed-workspace"), "{missing}");

    let unscoped = mcp.call("git_diff", args);
    assert_ne!(unscoped["isError"], true, "{unscoped}");
    assert!(unscoped["content"][0]["text"].as_str().unwrap().contains("+edited in launch directory"), "{unscoped}");
}

fn is_open(serve: &Serve, id: &str) -> bool {
    let state = serve.json("get_app_state", "{}", &[]);
    let workspaces = state["data"]["workspaces"].as_array().unwrap_or_else(|| panic!("no workspaces: {state}"));
    workspaces.iter().any(|ws| ws["workspace_id"] == id || ws["workspace_id"]["0"] == id)
}

#[test]
fn supervised_clients_cannot_run_teardown_through_archive_or_close() {
    let serve = Serve::start(&[]);
    let root = serve.root.path();
    let repo = root.join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-b", "trunk"]);
    git(&repo, &["commit", "--allow-empty", "-m", "first"]);
    let params = json!({ "repo_path": repo, "branch": "feat", "layout": "empty" });
    let created = serve.json("create_worktree_workspace", &params.to_string(), &[]);
    assert_eq!(created["ok"], true, "{created}");
    let id = created["data"]["workspace_id"].as_str().unwrap().to_owned();
    let ran = root.join("teardown-ran");
    serve.save_project_scripts(&repo, json!({ "teardown": [format!("touch '{}'", ran.display())] }));

    let mut supervised = Mcp::start(&serve, &["--client", "integration-bot", "--access", "supervised"]);
    let archived = supervised.call("workspace_archive", json!({ "workspace_id": id }));
    assert!(!ran.exists(), "a supervised workspace_archive ran the teardown: {archived}");
    assert_eq!(archived["isError"], true, "{archived}");
    assert!(archived["content"][0]["text"].as_str().unwrap().starts_with("access_denied: "), "{archived}");
    let closed = supervised.call("workspace_close", json!({ "workspace_id": id }));
    assert_eq!(closed["structuredContent"]["error"]["code"], "access_denied", "{closed}");
    let as_bot = [("CODEMUX_CLIENT", "integration-bot"), ("CODEMUX_ACCESS", "supervised")];
    for command in ["archive_workspace", "close_workspace"] {
        let refused = serve.json(command, &json!({ "workspace_id": id }).to_string(), &as_bot);
        assert!(!ran.exists(), "a supervised {command} ran the teardown: {refused}");
        assert_eq!(error_code(&refused), "access_denied", "{command}: {refused}");
    }
    assert!(is_open(&serve, &id), "a refused call closed the workspace");
    let names = supervised.tool_names();
    for hidden in ["workspace_archive", "workspace_close"] {
        assert!(!names.iter().any(|name| name == hidden), "supervised lists {hidden}: {names:?}");
    }

    let archived = serve.json_within("archive_workspace", &json!({ "workspace_id": id }).to_string(), Duration::from_secs(60));
    assert_eq!(archived["ok"], true, "{archived}");
    assert!(ran.exists(), "the owner's archive ran the teardown");
}

fn old_app_at(path: &Path) -> Arc<Mutex<Vec<String>>> {
    let _ = std::fs::remove_file(path);
    let listener = UnixListener::bind(path).unwrap();
    let seen = Arc::new(Mutex::new(Vec::new()));
    let recorded = Arc::clone(&seen);
    std::thread::spawn(move || {
        for stream in listener.incoming() {
            let Ok(stream) = stream else { return };
            for line in BufReader::new(&stream).lines() {
                let Ok(line) = line else { break };
                let command = serde_json::from_str::<Value>(&line).unwrap()["command"].as_str().unwrap().to_owned();
                recorded.lock().unwrap().push(command.clone());
                let reply = match command.as_str() {
                    "tool_call" => json!({"ok": false, "protocol_version": 1, "data": null, "error": "Unknown control command: tool_call"}),
                    _ => json!({"ok": true, "protocol_version": 1, "data": {}, "error": null}),
                };
                if writeln!(&stream, "{reply}").is_err() {
                    break;
                }
            }
        }
    });
    seen
}

#[test]
fn narrowed_mcp_refuses_an_old_app_that_replaced_a_new_one() {
    let mut serve = Serve::start(&[]);
    let status = serve.json("status", "{}", &[]);
    let socket = std::path::PathBuf::from(status["data"]["socket_path"].as_str().unwrap_or_else(|| panic!("{status}")));
    let mut mcp = Mcp::start(&serve, &["--access", "read-only"]);
    let listed = mcp.call("workspace_list", json!({}));
    assert_eq!(listed["isError"], false, "the new app answers: {listed}");

    serve.stop();
    let seen = old_app_at(&socket);
    let project = serve.root.path().join("project");
    std::fs::create_dir(&project).unwrap();
    let refused = mcp.call("workspace_create", json!({"path": project}));
    assert_eq!(refused["isError"], true, "{refused}");
    assert_eq!(refused["structuredContent"]["error"]["code"], "server_too_old", "{refused}");
    assert_eq!(*seen.lock().unwrap(), ["status"], "only the version probe reached the older app");
}

fn active_workspace(serve: &Serve) -> String {
    let state = serve.json("get_app_state", "{}", &[]);
    let active = &state["data"]["active_workspace_id"];
    active.as_str().or_else(|| active["0"].as_str()).unwrap_or_else(|| panic!("no active workspace: {state}")).to_owned()
}

#[test]
fn socket_legacy_create_arms_keep_shapes_and_focus() {
    let serve = Serve::start(&[]);
    let root = serve.root.path();
    let (first, second) = (root.join("first"), root.join("second"));
    for dir in [&first, &second] {
        std::fs::create_dir_all(dir).unwrap();
    }

    let created = serve.json("create_workspace", &json!({ "path": first }).to_string(), &[]);
    assert_eq!(created["ok"], true, "{created}");
    let id = created["data"]["workspace_id"].as_str().unwrap().to_owned();
    assert_eq!(created["data"]["cwd"], first.display().to_string());
    assert_eq!(created["data"]["created"], true);
    assert_eq!(active_workspace(&serve), id, "the legacy command still takes focus");

    let background = serve.json("create_workspace", &json!({ "path": second, "select": false }).to_string(), &[]);
    assert_eq!(background["ok"], true, "{background}");
    let other = background["data"]["workspace_id"].as_str().unwrap().to_owned();
    assert_ne!(other, id);
    assert_eq!(active_workspace(&serve), id, "select:false keeps focus where it was");

    let closed = serve.json("close_workspace", &json!({ "workspace_id": other }).to_string(), &[]);
    assert_eq!(closed["data"], json!({"workspace_id": other, "closed": true, "worktree_removed": false}), "{closed}");
    let missing = serve.json("close_workspace", "{}", &[]);
    assert_eq!(missing["error"], "Missing required parameter: workspace_id", "{missing}");
}

fn git(dir: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .current_dir(dir)
        .args(args)
        .env("GIT_AUTHOR_NAME", "Codemux test")
        .env("GIT_AUTHOR_EMAIL", "test@example.invalid")
        .env("GIT_COMMITTER_NAME", "Codemux test")
        .env("GIT_COMMITTER_EMAIL", "test@example.invalid")
        .env("GIT_CONFIG_NOSYSTEM", "1")
        .env("GIT_CONFIG_GLOBAL", dir.join(".no-global-gitconfig"))
        .output()
        .unwrap();
    assert!(output.status.success(), "git {args:?}: {}", String::from_utf8_lossy(&output.stderr));
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

#[test]
fn socket_worktree_default_base_is_repo_default_branch() {
    let serve = Serve::start(&[]);
    let repo = serve.root.path().join("trunk-repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-b", "trunk"]);
    git(&repo, &["commit", "--allow-empty", "-m", "first"]);
    let trunk = git(&repo, &["rev-parse", "HEAD"]);

    let params = json!({ "repo_path": repo, "branch": "feat", "layout": "empty" });
    let created = serve.json("create_worktree_workspace", &params.to_string(), &[]);
    assert_eq!(created["ok"], true, "{created}");
    let data = &created["data"];
    assert_eq!(data["base_branch"], "trunk", "{created}");
    assert_eq!(data["adopted"], false);
    let checkout = Path::new(data["cwd"].as_str().unwrap());
    assert_eq!(git(checkout, &["rev-parse", "HEAD"]), trunk);
    assert_eq!(git(checkout, &["branch", "--show-current"]), "feat");
    let id = data["workspace_id"].as_str().unwrap().to_owned();
    assert_eq!(active_workspace(&serve), id, "the legacy command still takes focus");

    let params = json!({ "repo_path": repo, "branch": "feat-2", "layout": "empty", "select": false });
    let background = serve.json("create_worktree_workspace", &params.to_string(), &[]);
    assert_eq!(background["data"]["base_branch"], "trunk", "{background}");
    assert_eq!(active_workspace(&serve), id, "select:false keeps focus where it was");

    let missing = serve.json("create_worktree_workspace", &json!({ "branch": "x" }).to_string(), &[]);
    assert_eq!(missing["error"], "Missing required parameter: repo_path", "{missing}");
}

const PASSPHRASE: &str = "correct horse battery";

fn write_owner_lock(root: &Path, passphrase: &str) {
    use argon2::password_hash::{PasswordHasher, SaltString};
    use std::os::unix::fs::DirBuilderExt;
    let mut dir = root.join("data");
    for part in [codemux_lib::APP_DIR_NAME, "owner"] {
        dir = dir.join(part);
        std::fs::DirBuilder::new().recursive(true).mode(0o700).create(&dir).unwrap();
        std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700)).unwrap();
    }
    let params = argon2::Params::new(8, 1, 1, None).unwrap();
    let salt = SaltString::encode_b64(b"integration-salt").unwrap();
    let verifier = argon2::Argon2::new(argon2::Algorithm::Argon2id, argon2::Version::V0x13, params)
        .hash_password(passphrase.as_bytes(), &salt)
        .unwrap()
        .to_string();
    let path = dir.join("verifier");
    std::fs::write(&path, format!("{verifier}\n")).unwrap();
    std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o600)).unwrap();
}

fn text(output: &std::process::Output) -> String {
    format!("{}{}", String::from_utf8_lossy(&output.stdout), String::from_utf8_lossy(&output.stderr))
}

fn pairing_token(output: &str) -> Option<&str> {
    output.lines().find_map(|line| line.trim().strip_prefix("Token:").map(str::trim))
}

fn free_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0").unwrap().local_addr().unwrap().port()
}

#[test]
fn without_the_lock_a_separate_cli_pairs_and_administers_the_connector() {
    let serve = Serve::start(&[]);
    let status = serve.cli(&["owner", "passphrase", "status"], &[]);
    assert!(text(&status).contains("The owner lock is off"), "{}", text(&status));

    let paired = serve.cli(&["remote", "pair", "--name", "phone"], &[]);
    let paired_text = text(&paired);
    assert!(paired.status.success(), "{paired_text}");
    assert!(paired_text.contains("Pairing link:"), "{paired_text}");
    let token = pairing_token(&paired_text).expect("a pairing token");
    assert!(!serve.log().contains(token), "the new link reached the server's own output");

    let port = free_port().to_string();
    let enabled = serve.cli(&["connector", "enable", "--port", &port, "--no-origin"], &[]);
    assert!(enabled.status.success(), "{}", text(&enabled));
    let issued = serve.cli(&["connector", "issue", "--label", "bot", "--access", "read-only"], &[]);
    assert!(issued.status.success(), "{}", text(&issued));
    let revoked = serve.cli(&["connector", "revoke", "bot"], &[]);
    assert!(revoked.status.success(), "{}", text(&revoked));
    let listed = serve.json("agent_connector_status", "{}", &[]);
    assert_eq!(listed["data"]["enabled"], true, "{listed}");
    assert!(listed["data"]["clients"].as_array().unwrap().is_empty(), "the grant was revoked: {listed}");
}

#[test]
fn with_the_lock_on_a_separate_cli_needs_the_passphrase_for_each_change() {
    let serve = Serve::start_locked(PASSPHRASE);
    assert_eq!(serve.json("status", "{}", &[])["ok"], true, "reads need no passphrase");
    let status = serve.cli(&["owner", "passphrase", "status"], &[]);
    assert!(text(&status).contains("The owner lock is on"), "{}", text(&status));

    let refused = serve.cli(&["remote", "pair"], &[]);
    let refused_text = text(&refused);
    assert!(!refused.status.success());
    assert!(refused_text.contains("owner passphrase") && refused_text.contains("interactive"), "{refused_text}");
    assert!(pairing_token(&refused_text).is_none(), "{refused_text}");
    for (command, params) in [
        ("notify", json!({"message": "must not appear"})),
        ("web_remote_pair", json!({})),
        ("agent_connector_set_config", json!({"enabled": true, "public_origin": null})),
        ("owner_lock_clear", json!({})),
    ] {
        let reply = serve.json(command, &params.to_string(), &[]);
        assert_eq!(error_code(&reply), "owner_proof_required", "{command}: {reply}");
    }

    let wrong = serve.raw("web_remote_pair", json!({}), Some("wrong horse battery"), None);
    assert_eq!(error_code(&wrong), "owner_proof_rejected", "{wrong}");

    let paired = serve.raw("web_remote_pair", json!({"name": "phone"}), Some(PASSPHRASE), None);
    assert_eq!(paired["ok"], true, "{paired}");
    let token = paired["data"]["token"].as_str().expect("a pairing token");
    assert!(!serve.log().contains(token), "the new link reached the server's own output");
    let port = free_port();
    let enabled = serve.raw("agent_connector_set_config", json!({"enabled": true, "public_origin": null, "port": port}), Some(PASSPHRASE), None);
    assert_eq!(enabled["ok"], true, "{enabled}");
    let issued = serve.raw("agent_connector_issue", json!({"label": "bot", "access": "read_only"}), Some(PASSPHRASE), None);
    assert_eq!(issued["ok"], true, "{issued}");
    let listed = serve.raw("agent_connector_status", json!({}), Some(PASSPHRASE), None);
    let client = listed["data"]["clients"][0]["id"].as_str().expect("the issued grant").to_owned();
    let revoked = serve.raw("agent_connector_revoke", json!({"client_id": client}), Some(PASSPHRASE), None);
    assert_eq!(revoked["ok"], true, "{revoked}");
    let listed = serve.raw("agent_connector_status", json!({}), Some(PASSPHRASE), None);
    assert!(listed["data"]["clients"].as_array().unwrap().is_empty(), "{listed}");

    let after = serve.raw("agent_connector_status", json!({}), None, None);
    assert_eq!(error_code(&after), "owner_proof_required", "{after}");
}

#[test]
fn wrong_passphrases_are_throttled() {
    let serve = Serve::start_locked(PASSPHRASE);
    for attempt in 0..5 {
        let wrong = serve.raw("notify", json!({"message": "x"}), Some("wrong horse battery"), None);
        assert_eq!(error_code(&wrong), "owner_proof_rejected", "attempt {attempt}: {wrong}");
    }
    let throttled = serve.raw("notify", json!({"message": "x"}), Some(PASSPHRASE), None);
    assert_eq!(error_code(&throttled), "owner_proof_rejected", "{throttled}");
    assert!(throttled["error"].as_str().unwrap().contains("Too many"), "{throttled}");
    std::thread::sleep(Duration::from_millis(1100));
    let allowed = serve.raw("notify", json!({"message": "x"}), Some(PASSPHRASE), None);
    assert_eq!(allowed["ok"], true, "the wait passed: {allowed}");
}

#[test]
fn agent_processes_cannot_manage_the_owner_lock() {
    let marker = [(AGENT_PROCESS, "1")];
    let verifier = json!({"verifier": "$argon2id$v=19$m=65536,t=3,p=1$c2FsdHNhbHRzYWx0$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g"}).to_string();

    let unlocked = Serve::start(&[]);
    let set = unlocked.json("owner_lock_set", &verifier, &marker);
    assert_eq!(error_code(&set), "admin_refused", "{set}");
    let cli = unlocked.cli(&["owner", "passphrase", "status"], &marker);
    assert!(text(&cli).contains("The owner lock is off"), "{}", text(&cli));
    let still_off = unlocked.json("owner_lock_status", "{}", &[]);
    assert_eq!(still_off["data"]["enabled"], false, "{still_off}");

    let locked = Serve::start_locked(PASSPHRASE);
    for command in ["owner_lock_clear", "web_remote_pair"] {
        let marked = locked.json(command, "{}", &marker);
        assert_eq!(error_code(&marked), "admin_refused", "{command}: {marked}");
        let proven = locked.raw(command, json!({}), Some(PASSPHRASE), Some("1"));
        assert_eq!(error_code(&proven), "admin_refused", "{command}: {proven}");
    }
    let replaced = locked.raw("owner_lock_set", serde_json::from_str(&verifier).unwrap(), Some(PASSPHRASE), Some("1"));
    assert_eq!(error_code(&replaced), "admin_refused", "{replaced}");
    let still_on = locked.json("owner_lock_status", "{}", &[]);
    assert_eq!(still_on["data"]["enabled"], true, "{still_on}");
}

fn in_terminal(serve: &Serve, args: &[&str], env: &[(&str, &str)], answers: &[&str]) -> (bool, String) {
    use portable_pty::{CommandBuilder, PtySize};
    let pty = portable_pty::native_pty_system()
        .openpty(PtySize { rows: 40, cols: 200, pixel_width: 0, pixel_height: 0 })
        .unwrap();
    let mut cmd = CommandBuilder::new(CODEMUX);
    cmd.env_clear();
    cmd.cwd(serve.root.path());
    let root = serve.root.path();
    for (key, value) in [
        ("HOME", root.to_path_buf()),
        ("PATH", "/usr/bin:/bin".into()),
        ("LANG", "C.UTF-8".into()),
        ("TERM", "dumb".into()),
        ("XDG_CONFIG_HOME", root.join("config")),
        ("XDG_DATA_HOME", root.join("data")),
        ("XDG_STATE_HOME", root.join("state")),
        ("XDG_CACHE_HOME", root.join("cache")),
        ("XDG_RUNTIME_DIR", root.join("run")),
    ] {
        cmd.env(key, value);
    }
    for (key, value) in env {
        cmd.env(key, value);
    }
    cmd.args(args);
    let mut child = pty.slave.spawn_command(cmd).unwrap();
    drop(pty.slave);
    let mut reader = pty.master.try_clone_reader().unwrap();
    let mut writer = pty.master.take_writer().unwrap();
    let master_fd = pty.master.as_raw_fd().expect("a pty master fd");
    let echoing = || {
        // SAFETY: `termios` is plain data and the fd stays open while `pty` lives.
        let mut termios: libc::termios = unsafe { std::mem::zeroed() };
        let read = unsafe { libc::tcgetattr(master_fd, &mut termios) };
        read != 0 || termios.c_lflag & libc::ECHO != 0
    };
    let (tx, rx) = mpsc::channel::<Vec<u8>>();
    std::thread::spawn(move || {
        let mut buffer = [0u8; 4096];
        while let Ok(read) = reader.read(&mut buffer) {
            if read == 0 || tx.send(buffer[..read].to_vec()).is_err() {
                break;
            }
        }
    });
    let mut output = Vec::new();
    let deadline = Instant::now() + Duration::from_secs(60);
    let mut answered = 0;
    while child.try_wait().unwrap().is_none() {
        assert!(Instant::now() < deadline, "the CLI never finished:\n{}", String::from_utf8_lossy(&output));
        if let Ok(chunk) = rx.recv_timeout(Duration::from_millis(100)) {
            output.extend(chunk);
        }
        let shown = String::from_utf8_lossy(&output).into_owned();
        if answered < answers.len() && shown.matches("passphrase: ").count() > answered && !echoing() {
            writer.write_all(format!("{}\r", answers[answered]).as_bytes()).unwrap();
            writer.flush().unwrap();
            answered += 1;
        }
    }
    while let Ok(chunk) = rx.recv_timeout(Duration::from_millis(300)) {
        output.extend(chunk);
    }
    let success = child.wait().unwrap().success();
    let output = String::from_utf8_lossy(&output).into_owned();
    for answer in answers {
        assert!(!output.contains(answer), "a passphrase was echoed:\n{output}");
    }
    (success, output)
}

#[test]
fn the_cli_asks_for_the_passphrase_at_a_terminal() {
    let serve = Serve::start_locked(PASSPHRASE);
    let (ok, output) = in_terminal(&serve, &["remote", "pair"], &[], &[PASSPHRASE]);
    assert_eq!(output.matches("Owner passphrase:").count(), 1, "asked once:\n{output}");
    assert!(ok && output.contains("Pairing link:"), "{output}");
    let token = pairing_token(&output).expect("a pairing token");
    assert!(!serve.log().contains(token), "the new link reached the server's own output");
    let (ok, output) = in_terminal(&serve, &["remote", "pair"], &[], &["wrong horse battery"]);
    assert!(!ok && output.contains("owner passphrase is incorrect"), "{output}");
}

#[test]
fn owner_commands_refuse_an_agent_before_any_prompt() {
    let marker = [(AGENT_PROCESS, "1")];
    for (serve, commands) in [
        (Serve::start(&[]), &["set"][..]),
        (Serve::start_locked(PASSPHRASE), &["change", "clear"][..]),
    ] {
        for command in commands {
            let (ok, output) = in_terminal(&serve, &["owner", "passphrase", command], &marker, &[]);
            assert!(!ok, "{command}: {output}");
            assert!(!output.contains("passphrase: "), "{command} prompted an agent:\n{output}");
            assert!(output.contains("admin_refused"), "{command}: {output}");
        }
    }
    let serve = Serve::start_locked(PASSPHRASE);
    let answers = ["wrong horse battery", "a brand new passphrase", "a brand new passphrase"];
    let (ok, output) = in_terminal(&serve, &["owner", "passphrase", "change"], &[], &answers);
    assert!(output.contains("Current owner passphrase:"), "{output}");
    assert!(!ok && output.contains("owner passphrase is incorrect"), "{output}");
    assert_eq!(serve.json("owner_lock_status", "{}", &[])["data"]["enabled"], true);
}

fn one_sign_in_api() -> (String, std::thread::JoinHandle<()>) {
    let listener = std::net::TcpListener::bind("127.0.0.1:0").unwrap();
    let api_url = format!("http://{}", listener.local_addr().unwrap());
    let api = std::thread::spawn(move || {
        let (mut stream, _) = listener.accept().unwrap();
        let mut reader = BufReader::new(stream.try_clone().unwrap());
        loop {
            let mut line = String::new();
            assert!(reader.read_line(&mut line).unwrap() > 0, "sign-in request ended before its headers");
            if line == "\r\n" {
                break;
            }
        }
        let body = r#"{"token":"live-token","expiresAt":"2099-01-01T00:00:00Z","user":{"id":"live-user","email":"live@example.com","name":null,"image":null}}"#;
        write!(stream, "HTTP/1.1 200 OK\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{body}", body.len()).unwrap();
        stream.flush().unwrap();
    });
    (api_url, api)
}

fn live_connect(serve: &Serve, env: &[(&str, &str)]) -> std::process::Output {
    let (api_url, api) = one_sign_in_api();
    let mut env = env.to_vec();
    env.extend([("CODEMUX_API_URL", api_url.as_str()), ("CODEMUX_PASSWORD", "live-password")]);
    let output = serve.cli(&["connect", "--email", "live@example.com"], &env);
    api.join().unwrap();
    output
}

#[test]
fn a_refused_live_connect_changes_neither_the_account_nor_remote_access() {
    let marker = [(AGENT_PROCESS, "1")];
    for (serve, env, refusal) in [
        (Serve::start_locked(PASSPHRASE), &[][..], "owner passphrase"),
        (Serve::start(&[]), &marker[..], "admin_refused"),
    ] {
        let before = serve.json("web_remote_status", "{}", &[]);
        let mut env = env.to_vec();
        env.extend([("CODEMUX_API_URL", "http://127.0.0.1:1"), ("CODEMUX_PASSWORD", "live-password")]);
        let refused = serve.cli(&["connect", "--email", "live@example.com"], &env);
        assert!(!refused.status.success(), "{}", text(&refused));
        assert!(text(&refused).contains(refusal), "{}", text(&refused));
        assert!(!text(&refused).contains("127.0.0.1:1"), "sign-in was attempted: {}", text(&refused));
        let account = serve.cli(&["login", "--status"], &[]);
        assert!(text(&account).contains("Not signed in"), "a refused connect saved the account: {}", text(&account));
        let after = serve.json("web_remote_status", "{}", &[]);
        for field in ["enabled", "relay_mode_enabled", "lan_enabled", "port", "bind_scope"] {
            assert_eq!(after["data"][field], before["data"][field], "{field} changed: {after}");
        }
    }

    let serve = Serve::start(&[]);
    let connected = live_connect(&serve, &[]);
    assert!(connected.status.success(), "{}\n{}", text(&connected), serve.log());
    assert!(text(&connected).contains("live@example.com"), "{}", text(&connected));
    let account = serve.cli(&["login", "--status"], &[]);
    assert!(text(&account).contains("live@example.com"), "{}", text(&account));
    let status = serve.json("web_remote_status", "{}", &[]);
    assert_eq!(status["data"]["relay_mode_enabled"], true, "{status}");
}

#[test]
fn concurrent_first_passphrases_let_exactly_one_win() {
    let serve = Serve::start(&[]);
    let verifiers = ["c2FsdEE", "c2FsdEI", "c2FsdEM", "c2FsdEQ"].map(|salt| {
        format!("$argon2id$v=19$m=65536,t=3,p=1${salt}$aGFzaGhhc2hoYXNoaGFzaGhhc2hoYXNoaGFzaGhhc2g")
    });
    let serve = &serve;
    let replies: Vec<Value> = std::thread::scope(|scope| {
        let threads: Vec<_> = verifiers
            .iter()
            .map(|verifier| scope.spawn(move || serve.raw("owner_lock_set", json!({"verifier": verifier}), None, None)))
            .collect();
        threads.into_iter().map(|thread| thread.join().unwrap()).collect()
    });
    assert_eq!(replies.iter().filter(|reply| reply["ok"] == true).count(), 1, "{replies:?}");
    for reply in replies.iter().filter(|reply| reply["ok"] != true) {
        let error = reply["error"].as_str().unwrap();
        assert!(error.contains("owner lock changed") || error.starts_with("owner_proof_required"), "{reply}");
    }
    assert_eq!(serve.json("owner_lock_status", "{}", &[])["data"]["enabled"], true);
}

fn saved_remote_config(root: &Path) -> Value {
    let db_path = root.join("config").join(codemux_lib::APP_DIR_NAME).join("codemux.db");
    let db = rusqlite::Connection::open(db_path).unwrap();
    db.busy_timeout(Duration::from_secs(5)).unwrap();
    let text: String = db
        .query_row("SELECT value FROM settings WHERE key = 'web_remote.config'", [], |row| row.get(0))
        .unwrap();
    serde_json::from_str(&text).unwrap()
}

/// `codemux connect off` asks the managed service to stop itself, naming its
/// systemd run. Only that run, and only for its owner, saves remote access
/// off and exits cleanly (status 0, so `Restart=on-failure` leaves it
/// stopped); every other request leaves it running.
#[test]
fn only_the_named_run_shuts_itself_down_for_the_owner() {
    let mut serve = Serve::start(&[("INVOCATION_ID", "run-a")]);
    let marker = [(AGENT_PROCESS, "1")];
    let other = serve.raw("web_remote_managed_shutdown", json!({"invocation_id": "run-b"}), None, None);
    assert!(other["error"].as_str().unwrap().contains("not that run"), "{other}");
    let agent = serve.json("web_remote_managed_shutdown", &json!({"invocation_id": "run-a"}).to_string(), &marker);
    assert_eq!(error_code(&agent), "admin_refused", "{agent}");
    std::thread::sleep(Duration::from_millis(500));
    assert!(serve.child.try_wait().unwrap().is_none(), "a refused request stopped the server");
    assert_eq!(serve.json("status", "{}", &[])["ok"], true);

    let accepted = serve.raw("web_remote_managed_shutdown", json!({"invocation_id": "run-a"}), None, None);
    assert_eq!(accepted["ok"], true, "{accepted}");
    let deadline = Instant::now() + Duration::from_secs(60);
    let status = loop {
        if let Some(status) = serve.child.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "the server did not stop itself:\n{}", serve.log());
        std::thread::sleep(Duration::from_millis(100));
    };
    assert!(status.success(), "a requested stop exits 0 ({status}):\n{}", serve.log());
    let saved = saved_remote_config(serve.root.path());
    assert_eq!(saved["relay_mode_enabled"], false, "{saved}");
    assert_eq!(saved["lan_enabled"], false, "{saved}");
    assert_eq!(saved["lan_explicitly_disabled"], true, "{saved}");

    let locked = Serve::start_locked(PASSPHRASE);
    let unproven = locked.raw("web_remote_managed_shutdown", json!({"invocation_id": "run-a"}), None, None);
    assert_eq!(error_code(&unproven), "owner_proof_required", "{unproven}");
}

#[test]
fn an_accepted_managed_stop_exits_cleanly_even_when_the_drain_times_out() {
    let mut serve = Serve::start(&[("INVOCATION_ID", "run-a")]);
    let repo = serve.root.path().join("repo");
    std::fs::create_dir_all(&repo).unwrap();
    git(&repo, &["init", "-b", "trunk"]);
    git(&repo, &["commit", "--allow-empty", "-m", "first"]);
    let created = serve.json("create_worktree_workspace", &json!({ "repo_path": repo, "branch": "feat", "layout": "empty" }).to_string(), &[]);
    assert_eq!(created["ok"], true, "{created}");
    let id = created["data"]["workspace_id"].as_str().unwrap().to_owned();
    let (started, release) = (serve.root.path().join("setup-started"), serve.root.path().join("setup-release"));
    let script = format!(
        "touch '{}'; i=0; while [ ! -e '{}' ] && [ $i -lt 1200 ]; do sleep 0.1; i=$((i+1)); done",
        started.display(),
        release.display()
    );
    serve.save_project_scripts(&repo, json!({ "setup": [script] }));
    struct Setup {
        cli: Child,
        release: std::path::PathBuf,
    }
    impl Drop for Setup {
        fn drop(&mut self) {
            let _ = std::fs::write(&self.release, "");
            let _ = self.cli.kill();
            let _ = self.cli.wait();
        }
    }
    let _setup = Setup {
        release: release.clone(),
        cli: {
        let mut cmd = Command::new(CODEMUX);
        isolate(&mut cmd, serve.root.path());
        cmd.args(["json", "rerun_setup", &json!({ "workspace_id": id }).to_string()])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .unwrap()
        },
    };
    let deadline = Instant::now() + Duration::from_secs(60);
    while !started.exists() {
        assert!(Instant::now() < deadline, "the setup script never started:\n{}", serve.log());
        std::thread::sleep(Duration::from_millis(50));
    }

    let accepted = serve.raw("web_remote_managed_shutdown", json!({"invocation_id": "run-a"}), None, None);
    assert_eq!(accepted["ok"], true, "{accepted}");
    let deadline = Instant::now() + Duration::from_secs(90);
    let status = loop {
        if let Some(status) = serve.child.try_wait().unwrap() {
            break status;
        }
        assert!(Instant::now() < deadline, "the server did not stop itself:\n{}", serve.log());
        std::thread::sleep(Duration::from_millis(200));
    };
    assert!(status.success(), "an accepted stop exits 0 even when teardown fails ({status}):\n{}", serve.log());
    assert!(
        serve.log().contains("stopped for `codemux connect off`; teardown reported:"),
        "the teardown problem is logged:\n{}", serve.log()
    );
    let saved = saved_remote_config(serve.root.path());
    assert_eq!(saved["relay_mode_enabled"], false, "{saved}");
    assert_eq!(saved["lan_enabled"], false, "{saved}");
}

