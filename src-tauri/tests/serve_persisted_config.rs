#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;

use std::time::Duration;

use codemux_lib::control::{send_control_request_as, ControlRequest};
use codemux_lib::web_remote::serve::{serve_startup, ServeOptions};
use codemux_lib::web_remote;

fn isolate_env(tmp: &std::path::Path) {
    for (key, sub) in [
        ("HOME", ""),
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "data"),
        ("XDG_STATE_HOME", "state"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_RUNTIME_DIR", "run"),
    ] {
        let dir = if sub.is_empty() {
            tmp.to_path_buf()
        } else {
            tmp.join(sub)
        };
        std::fs::create_dir_all(&dir).expect("create isolated state dir");
        if key == "XDG_RUNTIME_DIR" {
            std::fs::set_permissions(&dir, std::fs::Permissions::from_mode(0o700))
                .expect("make isolated runtime dir private");
        }
        std::env::set_var(key, &dir);
    }
    std::env::set_var("CODEMUX_DISABLE_PTY_DAEMON", "1");
    std::env::set_var("CODEMUX_API_URL", "http://127.0.0.1:1");
    std::env::remove_var("DISPLAY");
    std::env::remove_var("WAYLAND_DISPLAY");
}

fn free_loopback_port() -> u16 {
    std::net::TcpListener::bind("127.0.0.1:0")
        .expect("bind ephemeral port")
        .local_addr()
        .expect("local addr")
        .port()
}

fn wait_healthy(base: &str) {
    let client = reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(5))
        .build()
        .expect("http client");
    let deadline = std::time::Instant::now() + Duration::from_secs(5);
    loop {
        if let Ok(resp) = client.get(format!("{base}/api/health")).send() {
            if resp.status().is_success() {
                return;
            }
        }
        if std::time::Instant::now() > deadline {
            panic!("web-remote server at {base} never became healthy");
        }
        std::thread::sleep(Duration::from_millis(50));
    }
}

#[test]
fn serve_honours_persisted_config_and_never_clobbers_relay_mode() {
    let tmp = tempfile::tempdir().expect("tempdir");
    isolate_env(tmp.path());

    let port = free_loopback_port();

    let seeded = {
        let db = codemux_lib::database::init_database().expect("open isolated db");
        let cfg = web_remote::update_config_headless(&db, |cfg| {
            cfg.enabled = true;
            cfg.lan_enabled = true;
            cfg.port = port;
            cfg.bind_scope = web_remote::BIND_SCOPE_LOOPBACK.to_string();
            cfg.relay_mode_enabled = true;
            Ok(())
        })
        .expect("seed persisted web-remote config");
        assert!(cfg.relay_mode_enabled && cfg.enabled);
        cfg
    };

    let app = codemux_lib::build_headless_app().expect("headless serve app should build");
    let handle = app.handle().clone();

    let result = tauri::async_runtime::block_on(serve_startup(
        &handle,
        &ServeOptions {
            scope: None,
            port: None,
            relay: false,
        },
    ))
    .expect("serve startup should bind the persisted configuration");

    assert_eq!(
        result.status.port, seeded.port,
        "serve must bind the persisted port, not the {} default",
        web_remote::DEFAULT_PORT
    );
    assert_ne!(
        result.status.port,
        web_remote::DEFAULT_PORT,
        "test would be vacuous if the persisted port were the default"
    );
    assert_eq!(result.status.bind_scope, web_remote::BIND_SCOPE_LOOPBACK);
    assert!(result.status.running, "the listener should be up");
    wait_healthy(&format!("http://127.0.0.1:{port}"));

    assert!(
        result.status.relay_mode_enabled,
        "a persisted relay_mode_enabled must survive serve startup"
    );
    let persisted_after = {
        let db = codemux_lib::database::init_database().expect("reopen isolated db");
        web_remote::load_config_from_db(&db)
    };
    assert!(
        persisted_after.relay_mode_enabled,
        "serve must not persist relay_mode_enabled=false over the seeded row"
    );
    assert_eq!(persisted_after.port, port, "persisted port unchanged");
    assert_eq!(
        persisted_after.bind_scope,
        web_remote::BIND_SCOPE_LOOPBACK,
        "persisted scope unchanged"
    );
    assert!(persisted_after.enabled);

    assert!(
        result.status.iroh_node_id.is_some(),
        "relay mode should have brought the iroh identity up"
    );
    let registration = {
        let deadline = std::time::Instant::now() + Duration::from_secs(10);
        loop {
            let status = web_remote::web_remote_registration_status(handle.clone());
            if status.last_error.is_some() || status.registered {
                break status;
            }
            if std::time::Instant::now() > deadline {
                panic!("device registration never ran a pass under serve");
            }
            std::thread::sleep(Duration::from_millis(50));
        }
    };
    assert!(
        !registration.registered,
        "an isolated, signed-out test must never actually register"
    );
    assert_eq!(
        registration.last_error.as_deref(),
        Some("desktop signed out"),
        "registration should have reached the sign-in check (i.e. the loop is live)"
    );

    assert!(
        codemux_lib::control::control_server_is_running(),
        "serve must hold the machine's control endpoint (mutual exclusion + CLI)"
    );
    let pair = tauri::async_runtime::block_on(send_control_request_as(
        ControlRequest {
            command: "web_remote_pair".to_string(),
            params: serde_json::json!({ "name": "Phone" }),
        },
        None,
    ))
    .expect("control round-trip should reach the running serve instance");
    assert!(pair.ok, "web_remote_pair failed: {:?}", pair.error);
    let token = pair.data.as_ref().and_then(|d| d["token"].as_str());
    assert!(
        token.is_some_and(|t| !t.is_empty()),
        "the control pair round-trip should mint a token: {:?}",
        pair.data
    );

    let status = tauri::async_runtime::block_on(web_remote::web_remote_enable(handle.clone()))
        .expect("a plain enable on an already-running server should succeed");
    assert!(status.relay_mode_enabled, "live relay flag untouched by enable");
    let persisted_after_enable = {
        let db = codemux_lib::database::init_database().expect("reopen isolated db");
        web_remote::load_config_from_db(&db)
    };
    assert!(
        persisted_after_enable.relay_mode_enabled,
        "enable must never persist a relay_mode_enabled it was not asked to change"
    );
    assert_eq!(persisted_after_enable.port, port);

    let _ = web_remote::control_disable(&handle);
    drop(app);
}
