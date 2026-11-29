//! End-to-end integration test for `codemux-remote serve` + `codemux-remote mcp`.
//!
//! This is the headline-feature test for the headless daemon. It exercises the full
//! agent-on-the-remote-controls-Codemux loop, but locally so CI
//! can run it without SSH:
//!
//! 1. Spawn `codemux-remote serve` with an isolated `--state-dir`
//!    in a tempdir, on an ephemeral port.
//! 2. Poll the manifest file until the daemon has written it.
//! 3. Hit the daemon's `/health` endpoint to confirm it's live.
//! 4. Spawn `codemux-remote mcp` pointed at the same state-dir.
//!    Drive it over stdio with JSON-RPC: `initialize` → `tools/list`
//!    → `tools/call workspace_create` → `tools/call workspace_list`.
//! 5. Assert the workspace shows up in the list.
//! 6. Send SIGTERM to the daemon and verify the manifest is gone.
//!
//! `codemux-remote mcp` also starts with no daemon, and keeps working
//! when `serve` restarts under it with a new port and secret.
//!
//! Unix-only — `codemux-remote` itself is Unix-only (the PTY daemon
//! and the new serve mode both use Unix-only signals).

#![cfg(unix)]

use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{json, Value};
use tempfile::TempDir;

fn private_tempdir() -> TempDir {
    use std::os::unix::fs::PermissionsExt;
    tempfile::Builder::new()
        .permissions(std::fs::Permissions::from_mode(0o700))
        .tempdir()
        .unwrap()
}

fn binary_path() -> PathBuf {
    if let Ok(path) = std::env::var("CARGO_BIN_EXE_codemux-remote") {
        return PathBuf::from(path);
    }
    PathBuf::from("target/debug/codemux-remote")
}

/// Spawn `codemux-remote serve` with an isolated state dir and a
/// random ephemeral port. Returns the running child + the state dir
/// + the manifest contents (once they appear).
struct ServeFixture {
    child: Child,
    state_dir: TempDir,
    /// Isolated `HOME` for the daemon: worktrees and legacy registration
    /// cleanup must never reach the developer's own files.
    home: TempDir,
    endpoint: String,
    secret: String,
}

impl ServeFixture {
    fn start() -> Self {
        Self::start_with_home(TempDir::new().expect("home tempdir"))
    }

    /// Start the daemon with a `HOME` the caller seeded first (agent
    /// configs, an app layout). Its config dir is `<home>/.config`, so the
    /// developer's own Codemux app never decides who owns the `codemux`
    /// MCP name here.
    fn start_with_home(home: TempDir) -> Self {
        Self::start_in(private_tempdir(), home)
    }

    /// Start the daemon on an existing state dir and `HOME`, as a restart
    /// does. Every start picks a new port and secret.
    fn start_in(state_dir: TempDir, home: TempDir) -> Self {
        let bin = binary_path();
        assert!(
            bin.exists(),
            "codemux-remote binary not built at {:?}; \
             run `cargo build --bin codemux-remote` first",
            bin
        );
        // Spawn the daemon. Inherit stderr so test failures surface
        // the daemon's own diagnostics. Redirect stdout to /dev/null
        // because we don't care about it (the daemon logs to stderr).
        let mut cmd = Command::new(&bin);
        cmd.arg("serve")
            .arg("--state-dir")
            .arg(state_dir.path())
            .env("HOME", home.path())
            .env("XDG_CONFIG_HOME", home.path().join(".config"))
            .stdout(Stdio::null())
            .stderr(Stdio::inherit());
        let child = cmd.spawn().expect("spawn codemux-remote serve");

        // Wait for this daemon's manifest to appear (the daemon writes
        // it *after* bind succeeds; a restart may find the last one's).
        // Up to 10s.
        let manifest_path = state_dir.path().join("manifest.json");
        let deadline = Instant::now() + Duration::from_secs(10);
        let manifest: Value = loop {
            if let Ok(bytes) = std::fs::read(&manifest_path) {
                if let Ok(v) = serde_json::from_slice::<Value>(&bytes) {
                    if v["pid"] == json!(child.id()) {
                        break v;
                    }
                }
            }
            if Instant::now() > deadline {
                panic!("manifest never appeared at {}", manifest_path.display());
            }
            std::thread::sleep(Duration::from_millis(100));
        };
        let endpoint = manifest["endpoint"]
            .as_str()
            .expect("manifest.endpoint")
            .to_string();
        let secret = manifest["secret"]
            .as_str()
            .expect("manifest.secret")
            .to_string();

        // Confirm health probe before declaring readiness.
        let client = reqwest::blocking::Client::builder()
            .timeout(Duration::from_secs(2))
            .build()
            .unwrap();
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            if let Ok(resp) = client.get(format!("{endpoint}/health")).send() {
                if resp.status().is_success() {
                    break;
                }
            }
            if Instant::now() > deadline {
                panic!("daemon at {endpoint} never became healthy");
            }
            std::thread::sleep(Duration::from_millis(100));
        }

        Self { child, state_dir, home, endpoint, secret }
    }

    fn stop(mut self) {
        self.terminate();
    }

    /// Stop the daemon but keep its state dir and `HOME` for
    /// [`ServeFixture::start_in`].
    fn stop_and_keep_dirs(mut self) -> (TempDir, TempDir) {
        self.terminate();
        (self.state_dir, self.home)
    }

    fn terminate(&mut self) {
        // Send SIGTERM; serve handles it gracefully and cleans up.
        let pid = self.child.id() as i32;
        unsafe {
            libc::kill(pid, libc::SIGTERM);
        }
        // Wait up to 5s for the child to exit.
        let deadline = Instant::now() + Duration::from_secs(5);
        loop {
            match self.child.try_wait() {
                Ok(Some(_)) => break,
                _ if Instant::now() > deadline => {
                    eprintln!("[test] daemon didn't exit after SIGTERM; killing");
                    let _ = self.child.kill();
                    break;
                }
                _ => std::thread::sleep(Duration::from_millis(50)),
            }
        }
    }
}

#[test]
fn status_without_manifest_does_not_claim_a_service_stopped() {
    let fx = ServeFixture::start();
    let login_data = TempDir::new().unwrap();
    let status = Command::new(binary_path())
        .args(["serve", "status"])
        .env("HOME", fx.home.path())
        .env("XDG_DATA_HOME", login_data.path())
        .output();

    // The service is live in its own state directory. The login shell's
    // different XDG_DATA_HOME must not turn absence of that manifest into
    // evidence that the service has stopped.
    let service_status = Command::new(binary_path())
        .args(["serve", "status", "--state-dir"])
        .arg(fx.state_dir.path())
        .env("HOME", fx.home.path())
        .env("XDG_DATA_HOME", login_data.path())
        .output();
    fx.stop();

    let status = status.unwrap();
    assert!(!status.status.success());
    let report: Value = serde_json::from_slice(&status.stdout).unwrap();
    assert!(report["alive"].is_null(), "{report}");
    assert!(report["running_version"].is_null(), "{report}");
    let service_status = service_status.unwrap();
    assert!(
        service_status.status.success(),
        "{}",
        String::from_utf8_lossy(&service_status.stderr)
    );
    let report: Value = serde_json::from_slice(&service_status.stdout).unwrap();
    assert_eq!(report["alive"], json!(true));
}

#[test]
fn http_health_and_tools_list() {
    let fx = ServeFixture::start();
    let client = reqwest::blocking::Client::new();

    // Health works without auth.
    let resp = client
        .get(format!("{}/health", fx.endpoint))
        .send()
        .unwrap();
    assert_eq!(resp.status(), 200);

    // Authed: tools/list returns a non-empty catalog.
    let resp = client
        .get(format!("{}/tools/list", fx.endpoint))
        .bearer_auth(&fx.secret)
        .send()
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().unwrap();
    let names: Vec<&str> = body["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    for required in [
        "workspace_create",
        "workspace_list",
        "workspace_info",
        "workspace_close",
        "terminal_spawn",
        "terminal_write",
        "terminal_read",
        "app_status",
    ] {
        assert!(names.contains(&required), "missing tool {required}");
    }

    fx.stop();
}

#[test]
fn http_workspace_create_then_list() {
    let fx = ServeFixture::start();
    let client = reqwest::blocking::Client::new();

    // workspace_create
    let resp = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({
            "name": "workspace_create",
            "arguments": {
                "path": "/tmp/repo-e2e",
                "name": "demo",
                "branch": "feat/x"
            }
        }))
        .send()
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().unwrap();
    assert_eq!(body["ok"], json!(true));
    let id = body["data"]["workspace"]["id"]
        .as_str()
        .unwrap()
        .to_string();
    assert_eq!(body["data"]["workspace"]["name"], json!("demo"));
    assert_eq!(body["data"]["workspace"]["branch"], json!("feat/x"));

    // workspace_list contains it
    let resp = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({ "name": "workspace_list", "arguments": {} }))
        .send()
        .unwrap();
    let body: Value = resp.json().unwrap();
    let workspaces = body["data"]["workspaces"].as_array().unwrap();
    assert!(workspaces.iter().any(|w| w["id"] == json!(id)));

    // A body without `arguments` is a call with none. A tool that takes
    // none still refuses a key it doesn't know.
    let resp = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({ "name": "workspace_list" }))
        .send()
        .unwrap();
    assert_eq!(resp.status(), 200);
    let resp = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({ "name": "workspace_list", "arguments": { "detail": "full" } }))
        .send()
        .unwrap();
    assert_eq!(resp.status(), 400);
    let body: Value = resp.json().unwrap();
    assert_eq!(body["error"]["kind"], json!("invalid_input"));

    fx.stop();
}

/// Run `git -C <dir> <args>`, asserting success; returns trimmed stdout.
fn git(dir: &std::path::Path, args: &[&str]) -> String {
    let out = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(args)
        .output()
        .expect("spawn git");
    assert!(
        out.status.success(),
        "git {args:?} failed: {}",
        String::from_utf8_lossy(&out.stderr)
    );
    String::from_utf8_lossy(&out.stdout).trim().to_string()
}

/// Headless worktree provisioning parity (issue #78), end-to-end
/// through the real daemon over HTTP:
///
/// 1. A bare "origin" + a local clone whose `origin/main` is one
///    commit stale (a publisher clone pushed after the local clone).
/// 2. `worktree_create` against the local clone must land the new
///    branch on the FRESH origin tip (fetch-before-branch), not the
///    stale local ref.
/// 3. The gitignored `.env` must be copied into the worktree before
///    the tool returns.
/// 4. The repository's setup script waits for an explicit command
///    on the host, then runs with the advertised workspace environment.
#[test]
fn http_worktree_create_provisions_like_desktop() {
    let work = TempDir::new().expect("work tempdir");

    // Seed repo with provisioning config committed.
    let seed = work.path().join("seed");
    std::fs::create_dir_all(&seed).unwrap();
    git(&seed, &["init", "--initial-branch=main"]);
    git(&seed, &["config", "user.email", "t@e.com"]);
    git(&seed, &["config", "user.name", "T"]);
    std::fs::write(seed.join("README.md"), "hi").unwrap();
    std::fs::write(seed.join(".gitignore"), ".env\nsetup-ran.txt\n").unwrap();
    std::fs::create_dir_all(seed.join(".codemux")).unwrap();
    std::fs::write(
        seed.join(".codemux/config.json"),
        r#"{"setup": ["printf '%s|%s|%s|%s' \"$CODEMUX_BRANCH\" \"$CODEMUX_PORT\" \"$CODEMUX_ROOT_PATH\" \"$CODEMUX_WORKSPACE_PATH\" > setup-ran.txt"]}"#,
    )
    .unwrap();
    git(&seed, &["add", "."]);
    git(&seed, &["commit", "-m", "init"]);

    // Bare origin + local clone + publisher that makes local stale.
    let bare = work.path().join("origin.git");
    git(work.path(), &["clone", "--bare", seed.to_str().unwrap(), bare.to_str().unwrap()]);
    let local = work.path().join("local");
    git(work.path(), &["clone", bare.to_str().unwrap(), local.to_str().unwrap()]);
    let publisher = work.path().join("publisher");
    git(work.path(), &["clone", bare.to_str().unwrap(), publisher.to_str().unwrap()]);
    git(
        &publisher,
        &["-c", "user.name=T", "-c", "user.email=t@e.com",
          "commit", "--allow-empty", "-m", "remote-only"],
    );
    git(&publisher, &["push", "origin", "main"]);

    let remote_tip = git(&bare, &["rev-parse", "main"]);
    let stale = git(&local, &["rev-parse", "refs/remotes/origin/main"]);
    assert_ne!(stale, remote_tip, "precondition: local origin/main must be stale");

    // The gitignored .env exists only in the local clone's root —
    // exactly the untracked artifact the includes step must carry over.
    std::fs::write(local.join(".env"), "SECRET=remote-host").unwrap();

    // The fixture isolates HOME, so the worktree lands in its tempdir.
    let fx = ServeFixture::start();
    let client = reqwest::blocking::Client::new();

    let resp = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({
            "name": "worktree_create",
            "arguments": {
                "repo_path": local.to_string_lossy(),
                "branch": "provisioned",
                "base": "main"
            }
        }))
        .send()
        .unwrap();
    assert_eq!(resp.status(), 200);
    let body: Value = resp.json().unwrap();
    assert_eq!(body["ok"], json!(true), "body: {body}");

    let ws = &body["data"]["workspace"];
    let setup = &body["data"]["setup"];
    let wt = PathBuf::from(ws["path"].as_str().expect("workspace.path"));
    assert!(
        wt.starts_with(fx.home.path()),
        "worktree must live under the isolated HOME: {}",
        wt.display()
    );

    // (2) Fetch-before-branch: new branch starts at the fresh tip.
    assert_eq!(
        git(&wt, &["rev-parse", "HEAD"]),
        remote_tip,
        "daemon-created branch must start at the freshly-fetched origin/main"
    );

    // (3) Includes copied synchronously.
    assert_eq!(
        std::fs::read_to_string(wt.join(".env")).unwrap(),
        "SECRET=remote-host"
    );
    assert!(setup["includes_copied"]
        .as_array()
        .unwrap()
        .iter()
        .any(|v| v == ".env"));

    // (4) The daemon reports setup without running it automatically.
    assert_eq!(setup["setup_commands"], json!(1));
    assert_eq!(setup["setup_running"], json!(false));
    assert_eq!(setup["setup_requires_explicit_run"], json!(true));
    let port = setup["port"].as_u64().expect("setup.port");
    let marker = wt.join("setup-ran.txt");
    assert!(!marker.exists());
    let status = Command::new(binary_path())
        .args(["worktree", "setup", "--path"])
        .arg(&wt)
        .args([
            "--workspace-id", ws["id"].as_str().unwrap(),
            "--name", ws["name"].as_str().unwrap(),
            "--branch", "provisioned",
        ])
        .env("HOME", fx.home.path())
        .status()
        .unwrap();
    assert!(status.success());
    let recorded = std::fs::read_to_string(&marker).unwrap();
    let parts: Vec<&str> = recorded.split('|').collect();
    assert_eq!(parts.len(), 4, "marker: {recorded}");
    assert_eq!(parts[0], "provisioned", "CODEMUX_BRANCH");
    assert_eq!(parts[1], port.to_string(), "CODEMUX_PORT");
    assert_eq!(
        std::fs::canonicalize(parts[2]).unwrap(),
        std::fs::canonicalize(&local).unwrap(),
        "CODEMUX_ROOT_PATH"
    );
    assert_eq!(
        std::fs::canonicalize(parts[3]).unwrap(),
        std::fs::canonicalize(&wt).unwrap(),
        "CODEMUX_WORKSPACE_PATH"
    );

    fx.stop();
}

/// Where the `codemux` MCP name belongs to another program (here the
/// Codemux app's `codemux mcp`), the daemon leaves both agent configs
/// byte-identical.
#[test]
fn serve_keeps_a_foreign_codemux_mcp_entry() {
    let home = TempDir::new().unwrap();
    let claude = home.path().join(".claude.json");
    let claude_before = r#"{"mcpServers":{"codemux":{"command":"/usr/bin/codemux","args":["mcp"]}}}"#;
    std::fs::write(&claude, claude_before).unwrap();
    let vexis = home.path().join(".vexis").join("mcp-servers.yaml");
    let vexis_before = "servers:\n  - name: codemux\n    command: /usr/bin/codemux\n    args: [\"mcp\"]\n";
    std::fs::create_dir_all(vexis.parent().unwrap()).unwrap();
    std::fs::write(&vexis, vexis_before).unwrap();

    // Healthy means serve is past legacy cleanup: it runs before the router.
    let fx = ServeFixture::start_with_home(home);

    assert_eq!(std::fs::read_to_string(&claude).unwrap(), claude_before);
    assert_eq!(std::fs::read_to_string(&vexis).unwrap(), vexis_before);
    fx.stop();
}

/// On a remote-only host, the daemon leaves existing agent configs alone
/// and never adds a registration or creates a config file.
#[test]
fn serve_keeps_remote_only_agent_configs_unchanged() {
    let home = TempDir::new().unwrap();
    let claude = home.path().join(".claude.json");
    std::fs::write(
        &claude,
        r#"{"mcpServers":{"codemux":{"command":"/opt/old/codemux-remote","args":["mcp"]},"github":{"command":"gh-mcp"}}}"#,
    )
    .unwrap();
    let vexis = home.path().join(".vexis").join("mcp-servers.yaml");
    std::fs::create_dir_all(vexis.parent().unwrap()).unwrap();
    std::fs::write(
        &vexis,
        "servers:\n  - name: codemux\n    command: /opt/old/codemux-remote\n    args: [\"mcp\"]\n",
    )
    .unwrap();

    let claude_before = std::fs::read(&claude).unwrap();
    let vexis_before = std::fs::read(&vexis).unwrap();
    let fx = ServeFixture::start_with_home(home);
    assert_eq!(std::fs::read(&claude).unwrap(), claude_before);
    assert_eq!(std::fs::read(&vexis).unwrap(), vexis_before);
    fx.stop();

    // A config with no entry stays byte-identical too.
    let home = TempDir::new().unwrap();
    let claude = home.path().join(".claude.json");
    std::fs::write(&claude, r#"{"theme":"dark"}"#).unwrap();
    let fx = ServeFixture::start_with_home(home);
    assert_eq!(std::fs::read_to_string(&claude).unwrap(), r#"{"theme":"dark"}"#);
    assert!(!fx.home.path().join(".vexis").exists());
    fx.stop();

    let fx = ServeFixture::start();
    assert!(!fx.home.path().join(".claude.json").exists());
    assert!(!fx.home.path().join(".vexis").exists());
    fx.stop();
}

/// Once the Codemux app has saved its layout under this user's config dir,
/// `codemux` is the app's name: the daemon withdraws the entry it wrote and
/// keeps the user's other servers.
#[test]
fn serve_withdraws_its_entry_where_the_app_has_run() {
    let home = TempDir::new().unwrap();
    let layout = home.path().join(".config").join("codemux").join("layout.json");
    std::fs::create_dir_all(layout.parent().unwrap()).unwrap();
    std::fs::write(&layout, "{}").unwrap();
    let exe = std::fs::canonicalize(binary_path()).unwrap();
    let claude = home.path().join(".claude.json");
    std::fs::write(
        &claude,
        json!({ "mcpServers": {
            "codemux": { "command": exe, "args": ["mcp"] },
            "github": { "command": "gh-mcp" },
        }})
        .to_string(),
    )
    .unwrap();

    let fx = ServeFixture::start_with_home(home);

    let parsed: Value = serde_json::from_str(&std::fs::read_to_string(&claude).unwrap()).unwrap();
    assert!(parsed["mcpServers"].get("codemux").is_none(), "{parsed}");
    assert_eq!(parsed["mcpServers"]["github"]["command"], json!("gh-mcp"));
    fx.stop();
}

/// Drive `codemux-remote mcp` over stdio: initialize → tools/list →
/// tools/call workspace_create → tools/call workspace_list. This is
/// the actual code path a CLI agent (Claude Code, Codex) takes.
#[test]
fn mcp_stdio_roundtrip() {
    let fx = ServeFixture::start();
    let bin = binary_path();

    // Stash a copy of the secret + state_dir before we move the
    // fixture for stop() later.
    let state_dir_path = fx.state_dir.path().to_path_buf();

    let mut mcp = Command::new(&bin)
        .arg("mcp")
        .arg("--state-dir")
        .arg(&state_dir_path)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn codemux-remote mcp");

    let mut stdin = mcp.stdin.take().expect("mcp stdin");
    let stdout = mcp.stdout.take().expect("mcp stdout");
    let mut reader = BufReader::new(stdout);

    // 1) initialize
    send(&mut stdin, &json!({
        "jsonrpc": "2.0",
        "id": 1,
        "method": "initialize",
        "params": {
            "protocolVersion": "2024-11-05",
            "capabilities": {},
            "clientInfo": { "name": "test-client", "version": "0.0" }
        }
    }));
    let resp = recv(&mut reader);
    assert_eq!(resp["id"], json!(1));
    assert!(resp["result"]["serverInfo"]["name"]
        .as_str()
        .unwrap()
        .contains("codemux-remote"));
    assert_eq!(resp["result"]["protocolVersion"], json!("2024-11-05"));
    assert!(
        resp["result"]["instructions"]
            .as_str()
            .unwrap_or_default()
            .contains("does not run Codemux chats"),
        "{resp}"
    );

    // initialized notification (no response expected)
    send(&mut stdin, &json!({
        "jsonrpc": "2.0",
        "method": "notifications/initialized"
    }));

    // 2) tools/list
    send(&mut stdin, &json!({
        "jsonrpc": "2.0", "id": 2, "method": "tools/list", "params": {}
    }));
    let resp = recv(&mut reader);
    assert_eq!(resp["id"], json!(2));
    let names: Vec<&str> = resp["result"]["tools"]
        .as_array()
        .unwrap()
        .iter()
        .filter_map(|t| t["name"].as_str())
        .collect();
    assert!(names.contains(&"workspace_create"));
    assert!(names.contains(&"workspace_list"));

    // 3) tools/call workspace_create
    send(&mut stdin, &json!({
        "jsonrpc": "2.0",
        "id": 3,
        "method": "tools/call",
        "params": {
            "name": "workspace_create",
            "arguments": { "path": "/tmp/from-mcp", "name": "via-mcp" }
        }
    }));
    let resp = recv(&mut reader);
    assert_eq!(resp["id"], json!(3));
    assert!(
        resp["result"]["isError"].as_bool() == Some(false),
        "workspace_create reported error: {resp}"
    );
    let text = resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(text.contains("via-mcp"), "expected name in response text: {text}");

    // 4) tools/call workspace_list — confirm it's there.
    send(&mut stdin, &json!({
        "jsonrpc": "2.0",
        "id": 4,
        "method": "tools/call",
        "params": { "name": "workspace_list", "arguments": {} }
    }));
    let resp = recv(&mut reader);
    assert_eq!(resp["id"], json!(4));
    let list_text = resp["result"]["content"][0]["text"].as_str().unwrap();
    assert!(
        list_text.contains("via-mcp"),
        "workspace_list missing the workspace we just created: {list_text}"
    );

    // 5) The workspace is named `workspace_id`, and vexis-agent's `id`
    //    still works; desktop-only arguments are refused.
    let created: Value = serde_json::from_str(text).unwrap();
    let id = created["workspace"]["id"].as_str().unwrap();
    for (n, arguments) in [json!({ "workspace_id": id }), json!({ "id": id })]
        .into_iter()
        .enumerate()
    {
        let result = call_tool(
            &mut stdin,
            &mut reader,
            10 + n as u64,
            "workspace_info",
            arguments,
        );
        assert_eq!(result["isError"], json!(false), "{result}");
        assert!(tool_text(&result).contains("via-mcp"), "{result}");
    }
    let result = call_tool(
        &mut stdin,
        &mut reader,
        12,
        "workspace_close",
        json!({ "workspace_id": id, "delete_worktree": true }),
    );
    assert_eq!(result["isError"], json!(true), "{result}");
    assert!(
        tool_text(&result).contains("\"kind\": \"invalid_input\""),
        "{result}"
    );
    assert!(tool_text(&result).contains("delete_worktree"), "{result}");

    // 6) Close stdin → MCP server exits cleanly on EOF.
    drop(stdin);
    let _ = mcp.wait();

    fx.stop();
}

/// Without a daemon, `codemux-remote mcp` still starts, lists its tools,
/// and answers a call with a tool error the model can read, instead of
/// exiting before the client's `initialize`.
#[test]
fn mcp_without_a_daemon_still_answers_and_says_so() {
    let bin = binary_path();
    let state_dir = private_tempdir();

    let mut mcp = Command::new(&bin)
        .arg("mcp")
        .arg("--state-dir")
        .arg(state_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .expect("spawn codemux-remote mcp");
    let mut stdin = mcp.stdin.take().unwrap();
    for request in [
        json!({ "jsonrpc": "2.0", "id": 1, "method": "initialize", "params": { "protocolVersion": "2025-06-18" } }),
        json!({ "jsonrpc": "2.0", "method": "notifications/initialized" }),
        json!({ "jsonrpc": "2.0", "id": 2, "method": "tools/list" }),
        json!({ "jsonrpc": "2.0", "id": 3, "method": "tools/call",
                "params": { "name": "workspace_list", "arguments": {} } }),
    ] {
        send(&mut stdin, &request);
    }
    drop(stdin);
    let output = mcp.wait_with_output().expect("mcp exits at EOF");
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );

    let replies: Vec<Value> = String::from_utf8(output.stdout)
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .collect();
    assert_eq!(replies.len(), 3, "{replies:?}");
    assert_eq!(replies[0]["result"]["protocolVersion"], json!("2025-06-18"));
    assert_eq!(
        replies[1]["result"]["tools"].as_array().map(Vec::len),
        Some(12)
    );
    let result = &replies[2]["result"];
    assert_eq!(result["isError"], json!(true), "{result}");
    assert!(
        tool_text(result).contains("\"kind\": \"unavailable\""),
        "{result}"
    );
    assert!(tool_text(result).contains("isn't running"), "{result}");
}

/// A host upgrade restarts `serve` with a new port and secret under the
/// agents already running `codemux-remote mcp`. Their bridges must find
/// the new daemon without being restarted themselves.
#[test]
fn mcp_follows_the_daemon_across_restarts() {
    let fx = ServeFixture::start();
    let mut mcp = Command::new(binary_path())
        .arg("mcp")
        .arg("--state-dir")
        .arg(fx.state_dir.path())
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::inherit())
        .spawn()
        .expect("spawn codemux-remote mcp");
    let mut stdin = mcp.stdin.take().unwrap();
    let mut reader = BufReader::new(mcp.stdout.take().unwrap());
    let started_at = |result: &Value| -> String {
        assert_eq!(result["isError"], json!(false), "{result}");
        let status: Value = serde_json::from_str(tool_text(result)).unwrap();
        status["started_at"].as_str().unwrap().to_string()
    };

    let first = started_at(&call_tool(
        &mut stdin,
        &mut reader,
        1,
        "app_status",
        json!({}),
    ));

    // Down: a call says so, as a tool error.
    let secret = fx.secret.clone();
    let (state_dir, home) = fx.stop_and_keep_dirs();
    let result = call_tool(&mut stdin, &mut reader, 2, "workspace_list", json!({}));
    assert_eq!(result["isError"], json!(true), "{result}");
    assert!(
        tool_text(&result).contains("\"kind\": \"unavailable\""),
        "{result}"
    );

    // Back up with a new secret: the next call reaches it.
    let fx = ServeFixture::start_in(state_dir, home);
    assert_ne!(fx.secret, secret);
    let second = started_at(&call_tool(
        &mut stdin,
        &mut reader,
        3,
        "app_status",
        json!({}),
    ));
    assert_ne!(second, first);

    // Restarted between two calls, with nothing in between.
    let (state_dir, home) = fx.stop_and_keep_dirs();
    let fx = ServeFixture::start_in(state_dir, home);
    let third = started_at(&call_tool(
        &mut stdin,
        &mut reader,
        4,
        "app_status",
        json!({}),
    ));
    assert_ne!(third, second);

    drop(stdin);
    assert!(mcp.wait().unwrap().success());
    fx.stop();
}

#[test]
fn serve_status_reports_alive() {
    let fx = ServeFixture::start();
    let bin = binary_path();
    let out = Command::new(&bin)
        .arg("serve")
        .arg("status")
        .arg("--state-dir")
        .arg(fx.state_dir.path())
        .output()
        .expect("status");
    assert!(out.status.success(), "status failed");
    let json: Value = serde_json::from_slice(&out.stdout).unwrap();
    assert_eq!(json["alive"], json!(true));
    assert!(json["endpoint"].as_str().unwrap().starts_with("http://127.0.0.1:"));
    fx.stop();
}

#[test]
fn serve_status_reports_absent_when_no_manifest() {
    let bin = binary_path();
    let state_dir = private_tempdir();
    let out = Command::new(&bin)
        .arg("serve")
        .arg("status")
        .arg("--state-dir")
        .arg(state_dir.path())
        .output()
        .expect("status");
    assert!(!out.status.success(), "expected nonzero exit when no manifest");
}

#[test]
fn unsafe_state_manifest_cannot_block_start_or_signal_a_process() {
    use std::os::unix::fs::PermissionsExt;

    let temp = private_tempdir();
    let state = temp.path().join("unsafe-state");
    std::fs::create_dir(&state).unwrap();
    std::fs::set_permissions(&state, std::fs::Permissions::from_mode(0o777)).unwrap();
    let manifest_path = state.join("manifest.json");
    let manifest = |pid| {
        json!({
            "endpoint": "http://127.0.0.1:1",
            "secret": "untrusted",
            "pid": pid,
            "started_at": "2026-01-01T00:00:00Z",
            "host_id": "test"
        })
    };
    std::fs::write(
        &manifest_path,
        serde_json::to_vec(&manifest(std::process::id())).unwrap(),
    )
    .unwrap();

    let bin = binary_path();
    for args in [vec!["serve"], vec!["serve", "status"]] {
        let output = Command::new(&bin)
            .args(args)
            .arg("--state-dir")
            .arg(&state)
            .output()
            .unwrap();
        let stderr = String::from_utf8_lossy(&output.stderr);
        assert!(
            !output.status.success(),
            "untrusted manifest was accepted: {stderr}"
        );
        assert!(stderr.contains("state directory"), "{stderr}");
        assert!(stderr.contains("service manager"), "{stderr}");
        assert!(!stderr.contains("already running"), "{stderr}");
    }

    let mut target = Command::new("sleep")
        .arg("30")
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .spawn()
        .unwrap();
    std::fs::write(
        &manifest_path,
        serde_json::to_vec(&manifest(target.id())).unwrap(),
    )
    .unwrap();
    let stop = Command::new(&bin)
        .args(["serve", "stop", "--state-dir"])
        .arg(&state)
        .output()
        .unwrap();
    let target_alive = target.try_wait().unwrap().is_none();
    let unsafe_mode = std::fs::metadata(&state).unwrap().permissions().mode() & 0o777;

    // A private directory can still contain a final symlink left by a
    // legacy writer. It must not supply the PID for `serve stop` either.
    std::fs::set_permissions(&state, std::fs::Permissions::from_mode(0o700)).unwrap();
    let outside = temp.path().join("outside-manifest.json");
    std::fs::write(
        &outside,
        serde_json::to_vec(&manifest(target.id())).unwrap(),
    )
    .unwrap();
    std::fs::set_permissions(&outside, std::fs::Permissions::from_mode(0o600)).unwrap();
    std::fs::remove_file(&manifest_path).unwrap();
    std::os::unix::fs::symlink(&outside, &manifest_path).unwrap();
    let symlink_stop = Command::new(&bin)
        .args(["serve", "stop", "--state-dir"])
        .arg(&state)
        .output()
        .unwrap();
    let target_alive_after_symlink = target.try_wait().unwrap().is_none();
    let _ = target.kill();
    let _ = target.wait();
    let stderr = String::from_utf8_lossy(&stop.stderr);
    assert!(
        !stop.status.success(),
        "untrusted manifest was accepted: {stderr}"
    );
    assert!(stderr.contains("service manager"), "{stderr}");
    assert!(
        target_alive,
        "serve stop signaled the PID in an untrusted manifest"
    );
    assert_eq!(unsafe_mode, 0o777);
    assert!(
        !symlink_stop.status.success(),
        "serve stop trusted a symlinked manifest: {}",
        String::from_utf8_lossy(&symlink_stop.stderr)
    );
    assert!(
        target_alive_after_symlink,
        "serve stop signaled a symlinked PID"
    );
}

#[test]
fn second_serve_refuses_when_first_is_running() {
    let fx = ServeFixture::start();
    let bin = binary_path();
    // Try to start a second instance against the same state-dir.
    let out = Command::new(&bin)
        .arg("serve")
        .arg("--state-dir")
        .arg(fx.state_dir.path())
        .stderr(Stdio::piped())
        .stdout(Stdio::piped())
        .output()
        .expect("second serve");
    assert!(!out.status.success(), "second serve should refuse to start");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("already running"),
        "expected 'already running' message, got: {stderr}"
    );
    fx.stop();
}

/// `codemux-remote workspace register` should register a workspace
/// in the running daemon's registry. This is what the desktop's push
/// flow runs over SSH right after a successful rsync — the workspace
/// then shows up in `workspace_list` from any MCP-aware agent on the
/// remote, without the agent having to know it exists.
#[test]
fn workspace_register_subcommand_registers_in_daemon() {
    let fx = ServeFixture::start();
    let bin = binary_path();

    // First check the registry is empty.
    let client = reqwest::blocking::Client::new();
    let listed = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({ "name": "workspace_list", "arguments": {} }))
        .send()
        .unwrap()
        .json::<Value>()
        .unwrap();
    assert_eq!(
        listed["data"]["workspaces"].as_array().unwrap().len(),
        0,
        "fresh daemon should have no workspaces"
    );

    // Run `codemux-remote workspace register …` exactly as the push
    // flow does over SSH.
    let out = Command::new(&bin)
        .arg("workspace")
        .arg("register")
        .arg("--state-dir")
        .arg(fx.state_dir.path())
        .arg("--path")
        .arg("/tmp/from-push")
        .arg("--name")
        .arg("from-push-test")
        .arg("--branch")
        .arg("feat/x")
        .stderr(Stdio::inherit())
        .output()
        .expect("run workspace register");
    assert!(
        out.status.success(),
        "workspace register failed: stderr already printed"
    );
    let printed: Value = serde_json::from_slice(&out.stdout).expect("workspace JSON on stdout");
    assert_eq!(printed["name"], json!("from-push-test"));
    assert_eq!(printed["branch"], json!("feat/x"));
    assert_eq!(printed["path"], json!("/tmp/from-push"));

    // Confirm via HTTP.
    let listed = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({ "name": "workspace_list", "arguments": {} }))
        .send()
        .unwrap()
        .json::<Value>()
        .unwrap();
    let ws = listed["data"]["workspaces"]
        .as_array()
        .unwrap()
        .iter()
        .find(|w| w["name"] == json!("from-push-test"))
        .expect("registered workspace must appear in workspace_list");
    assert_eq!(ws["branch"], json!("feat/x"));

    fx.stop();
}

/// `workspace register` waits for the daemon to come up if it's
/// briefly absent, then fails with a clear message if it never does.
/// This is the "systemctl --user enable --now codemux-remote just
/// returned, but the daemon hasn't bound its port yet" case the push
/// flow hits in the wild.
#[test]
fn workspace_register_fails_clean_without_daemon() {
    let bin = binary_path();
    let state_dir = private_tempdir();

    let out = Command::new(&bin)
        .arg("workspace")
        .arg("register")
        .arg("--state-dir")
        .arg(state_dir.path())
        .arg("--path")
        .arg("/tmp/anywhere")
        .arg("--connect-timeout-secs")
        .arg("1")
        .stderr(Stdio::piped())
        .stdout(Stdio::piped())
        .output()
        .expect("run workspace register");
    assert!(!out.status.success(), "should fail when no daemon");
    let stderr = String::from_utf8_lossy(&out.stderr);
    assert!(
        stderr.contains("did not become healthy"),
        "expected timeout message, got: {stderr}"
    );
}

/// terminal_spawn → terminal_write → terminal_read end-to-end. The
/// MCP agent's killer use case: drive a shell on the remote.
#[test]
fn terminal_spawn_write_read_via_http() {
    let fx = ServeFixture::start();
    let client = reqwest::blocking::Client::new();

    let resp = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({
            "name": "terminal_spawn",
            "arguments": { "cwd": "/tmp", "command": "/bin/sh" }
        }))
        .send()
        .unwrap();
    let body: Value = resp.json().unwrap();
    assert_eq!(body["ok"], json!(true), "terminal_spawn failed: {body}");
    let tid = body["data"]["terminal"]["id"].as_str().unwrap().to_string();

    // Write a marker the shell will echo back.
    let resp = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({
            "name": "terminal_write",
            "arguments": {
                "terminal_id": tid,
                "data": "printf 'PTY-MARKER-OK\\n'\n"
            }
        }))
        .send()
        .unwrap();
    assert_eq!(resp.status(), 200);

    // Poll terminal_read until the marker appears (or fail after 2s).
    let deadline = Instant::now() + Duration::from_secs(2);
    let mut found = false;
    while Instant::now() < deadline {
        let resp = client
            .post(format!("{}/tools/call", fx.endpoint))
            .bearer_auth(&fx.secret)
            .json(&json!({
                "name": "terminal_read",
                "arguments": { "terminal_id": tid }
            }))
            .send()
            .unwrap();
        let body: Value = resp.json().unwrap();
        let text = body["data"]["data"].as_str().unwrap_or("");
        if text.contains("PTY-MARKER-OK") {
            found = true;
            break;
        }
        std::thread::sleep(Duration::from_millis(50));
    }
    assert!(found, "PTY marker never echoed back");

    // Close.
    let _ = client
        .post(format!("{}/tools/call", fx.endpoint))
        .bearer_auth(&fx.secret)
        .json(&json!({
            "name": "terminal_close",
            "arguments": { "terminal_id": tid }
        }))
        .send()
        .unwrap();
    fx.stop();
}

// ─── stdio helpers for the MCP test ──────────────────────────────

fn send<W: Write>(w: &mut W, value: &Value) {
    let line = serde_json::to_string(value).unwrap();
    writeln!(w, "{line}").unwrap();
    w.flush().unwrap();
}

/// One `tools/call` over stdio; returns its `result`.
fn call_tool<W: Write, R: BufRead>(
    w: &mut W,
    r: &mut R,
    id: u64,
    name: &str,
    arguments: Value,
) -> Value {
    send(
        w,
        &json!({
            "jsonrpc": "2.0",
            "id": id,
            "method": "tools/call",
            "params": { "name": name, "arguments": arguments }
        }),
    );
    let resp = recv(r);
    assert_eq!(resp["id"], json!(id), "{resp}");
    assert!(
        resp.get("error").is_none(),
        "a tool call is not a JSON-RPC error: {resp}"
    );
    resp["result"].clone()
}

fn tool_text(result: &Value) -> &str {
    result["content"][0]["text"].as_str().unwrap_or_default()
}

fn recv<R: BufRead>(r: &mut R) -> Value {
    let mut line = String::new();
    let read = r.read_line(&mut line).expect("mcp stdout read");
    assert!(read > 0, "mcp stdout closed before response");
    serde_json::from_str(line.trim())
        .unwrap_or_else(|e| panic!("mcp returned non-JSON: {line:?}: {e}"))
}
