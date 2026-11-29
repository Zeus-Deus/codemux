//! `codemux connect` against a running instance decides the LAN listener on
//! that instance's own saved switches. With both transports off and LAN
//! explicitly turned off, a plain `connect` turns on only the relay, as the
//! offline `connect` does; an explicit `--port` still opens the listener.

#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;

use codemux_lib::web_remote;
use codemux_lib::web_remote::serve::{serve_startup, ServeOptions};

#[test]
fn live_connect_keeps_an_explicit_lan_off_choice() {
    let tmp = tempfile::tempdir().expect("tempdir");
    for (key, sub) in [
        ("HOME", ""),
        ("XDG_CONFIG_HOME", "config"),
        ("XDG_DATA_HOME", "data"),
        ("XDG_STATE_HOME", "state"),
        ("XDG_CACHE_HOME", "cache"),
        ("XDG_RUNTIME_DIR", "run"),
    ] {
        let dir = tmp.path().join(sub);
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

    let port = std::net::TcpListener::bind("127.0.0.1:0")
        .expect("bind ephemeral port")
        .local_addr()
        .expect("local addr")
        .port();
    {
        // Relay-only, then relay switched off: both transports off, with
        // the LAN-off choice remembered.
        let db = codemux_lib::database::init_database().expect("open isolated db");
        web_remote::update_config_headless(&db, |cfg| {
            cfg.enabled = true;
            cfg.lan_enabled = false;
            cfg.relay_mode_enabled = true;
            cfg.port = port;
            cfg.bind_scope = web_remote::BIND_SCOPE_LOOPBACK.to_string();
            Ok(())
        })
        .expect("seed relay-only config");
        web_remote::update_config_headless(&db, |cfg| {
            web_remote::connect::apply_disconnect_request(cfg);
            Ok(())
        })
        .expect("persist relay off");
        let cfg = web_remote::load_config_from_db(&db);
        assert!(!cfg.relay_mode_enabled && !cfg.lan_enabled && cfg.lan_explicitly_disabled);
    }

    let app = codemux_lib::build_headless_app().expect("headless serve app should build");
    let handle = app.handle().clone();
    let started = tauri::async_runtime::block_on(serve_startup(
        &handle,
        &ServeOptions { scope: None, port: None, relay: false },
    ))
    .expect("bare serve startup succeeds");
    assert!(!started.status.lan_enabled && !started.status.running);

    // A plain `connect` to the running instance: relay on, listener still off.
    let connected = tauri::async_runtime::block_on(web_remote::control_connect(&handle, None, None))
        .expect("live connect succeeds");
    assert!(connected.status.relay_mode_enabled, "connect turns the relay on");
    assert!(!connected.status.lan_enabled && !connected.status.running, "the LAN-off choice stands");
    let probe = std::net::TcpListener::bind(("127.0.0.1", port)).expect("nothing listens on the saved port");
    drop(probe);
    let db = codemux_lib::database::init_database().expect("reopen isolated db");
    let cfg = web_remote::load_config_from_db(&db);
    assert!(cfg.relay_mode_enabled && !cfg.lan_enabled && cfg.lan_explicitly_disabled, "{cfg:?}");

    // An explicit `--port` asks for the listener, and gets it.
    let opened = tauri::async_runtime::block_on(web_remote::control_connect(&handle, None, Some(port)))
        .expect("live connect with a port succeeds");
    assert!(opened.status.lan_enabled && opened.status.running, "{:?}", opened.status);
    let cfg = web_remote::load_config_from_db(&db);
    assert!(cfg.lan_enabled && !cfg.lan_explicitly_disabled, "{cfg:?}");
    drop(app);
}
