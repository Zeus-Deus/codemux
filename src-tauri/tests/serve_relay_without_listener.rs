#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;

use std::time::{Duration, Instant};

use codemux_lib::web_remote;
use codemux_lib::web_remote::serve::{serve_startup, ServeOptions};

fn isolate_env(tmp: &std::path::Path, api_url: &str) {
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
    std::env::set_var("CODEMUX_API_URL", api_url);
    std::env::remove_var("DISPLAY");
    std::env::remove_var("WAYLAND_DISPLAY");
}

fn wait_for<T>(what: &str, timeout: Duration, mut probe: impl FnMut() -> Option<T>) -> T {
    let deadline = Instant::now() + timeout;
    loop {
        if let Some(v) = probe() {
            return v;
        }
        if Instant::now() > deadline {
            panic!("timed out waiting for {what}");
        }
        std::thread::sleep(Duration::from_millis(100));
    }
}

fn healthy(port: u16) -> bool {
    reqwest::blocking::Client::builder()
        .timeout(Duration::from_secs(2))
        .build()
        .expect("http client")
        .get(format!("http://127.0.0.1:{port}/api/health"))
        .send()
        .is_ok_and(|r| r.status().is_success())
}

#[test]
fn relay_registers_while_the_lan_listener_cannot_bind() {
    let mut api = mockito::Server::new();
    let devices = api
        .mock("POST", "/api/devices")
        .match_header("authorization", "Bearer test-bearer")
        .with_status(200)
        .with_header("content-type", "application/json")
        .with_body("{}")
        .expect_at_least(1)
        .create();

    let tmp = tempfile::tempdir().expect("tempdir");
    isolate_env(tmp.path(), &api.url());

    let blocker = std::net::TcpListener::bind("127.0.0.1:0").expect("bind blocker");
    let port = blocker.local_addr().expect("blocker addr").port();

    {
        let db = codemux_lib::database::init_database().expect("open isolated db");
        web_remote::update_config_headless(&db, |cfg| {
            cfg.enabled = true;
            cfg.lan_enabled = true;
            cfg.port = port;
            cfg.bind_scope = web_remote::BIND_SCOPE_LOOPBACK.to_string();
            cfg.relay_mode_enabled = true;
            Ok(())
        })
        .expect("seed config");
        let user = codemux_lib::auth::AuthUser {
            id: "user-1".to_string(),
            email: "desktop@example.com".to_string(),
            name: None,
            image: None,
        };
        codemux_lib::auth::save_auth(&db, "test-bearer", "2099-01-01T00:00:00Z", Some(&user))
            .expect("seed signed-in desktop");
    }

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
    .expect("relay mode must keep serve up when only the LAN bind fails");
    assert!(result.status.enabled, "remote access stays on");
    assert!(
        !result.status.running,
        "the listener cannot be up — its port is taken"
    );
    let bind_error = result
        .status
        .bind_error
        .clone()
        .expect("a failed bind must be reported, not left as 'starting'");
    assert!(!bind_error.is_empty());
    assert!(
        result.status.relay_running,
        "the relay endpoint came up without the listener"
    );
    let node_id = result
        .status
        .iroh_node_id
        .clone()
        .expect("relay identity exists");

    let registration = wait_for("device registration", Duration::from_secs(20), || {
        let s = web_remote::web_remote_registration_status(handle.clone());
        s.registered.then_some(s)
    });
    assert_eq!(registration.node_id.as_deref(), Some(node_id.as_str()));
    devices.assert();
    let status = web_remote::web_remote_status(handle.clone());
    assert!(status.device_registered);
    assert_eq!(status.registration_error, None);

    let err = web_remote::control_pair(&handle, None).expect_err("pairing must refuse");
    assert!(err.contains("isn't listening"), "names the cause: {err}");

    let blocker2 = std::net::TcpListener::bind("127.0.0.1:0").expect("bind second blocker");
    let port2 = blocker2.local_addr().expect("second blocker addr").port();
    let enabled = tauri::async_runtime::block_on(web_remote::control_enable(
        &handle,
        None,
        Some(port2),
    ))
    .expect("with relay on, a taken --port must not fail the enable");
    assert_eq!(enabled.status.port, port2, "the new port is kept");
    assert!(!enabled.status.running, "the new port is taken too");
    assert!(
        enabled.status.bind_error.is_some(),
        "the bind failure is reported as the status's bind_error"
    );
    assert!(enabled.status.relay_running, "relay stays up");
    let port = port2;
    drop(blocker);
    let blocker = blocker2;

    drop(blocker);
    wait_for(
        "the listener retry to bind",
        Duration::from_secs(30),
        || {
            web_remote::web_remote_status(handle.clone())
                .running
                .then_some(())
        },
    );
    assert!(healthy(port), "the recovered listener serves /api/health");
    let status = web_remote::web_remote_status(handle.clone());
    assert_eq!(status.bind_error, None, "the error clears once bound");
    assert!(status.relay_running, "relay was never interrupted");

    let lan_setting = |on: bool| {
        tauri::async_runtime::block_on(web_remote::web_remote_set_config(
            handle.clone(),
            None,
            None,
            None,
            None,
            None,
            None,
            Some(on),
        ))
    };
    let status = lan_setting(false).expect("LAN listener off");
    assert!(status.enabled && !status.lan_enabled, "kill switch stays on");
    assert!(!status.running && status.bind_error.is_none());
    assert!(status.relay_running, "relay-only: the relay stays up");
    assert!(!healthy(port), "nothing listens on the LAN port any more");
    let err = web_remote::control_pair(&handle, None).expect_err("no pairing link without the listener");
    assert!(err.contains("On my network"), "names the switch: {err}");
    let status = lan_setting(true).expect("LAN listener back on");
    assert!(status.running, "the listener rebinds right away");
    assert!(healthy(port));
    assert!(status.relay_running);

    web_remote::control_disable(&handle).expect("disable");
    let status = web_remote::web_remote_status(handle.clone());
    assert!(!status.relay_running && !status.running && status.bind_error.is_none());
    tauri::async_runtime::block_on(web_remote::web_remote_set_config(
        handle.clone(),
        None,
        None,
        None,
        None,
        None,
        Some(false),
        None,
    ))
    .expect("relay off");
    let blocker = std::net::TcpListener::bind(("127.0.0.1", port)).expect("re-occupy port");
    let err = tauri::async_runtime::block_on(web_remote::web_remote_enable(handle.clone()))
        .expect_err("with relay off, a failed bind must fail the enable");
    assert!(!err.is_empty());
    let status = web_remote::web_remote_status(handle.clone());
    assert!(!status.enabled, "rolled back — nothing would be running");
    assert_eq!(status.bind_error, None);
    let persisted = {
        let db = codemux_lib::database::init_database().expect("reopen isolated db");
        web_remote::load_config_from_db(&db)
    };
    assert!(!persisted.enabled, "the rollback is persisted");

    drop(blocker);
    drop(app);
}
