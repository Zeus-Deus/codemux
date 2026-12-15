#![cfg(unix)]

use std::os::unix::fs::PermissionsExt;

use serde_json::{json, Value};
use tauri::ipc::{CallbackFn, InvokeResponseBody};
use tauri::test::get_ipc_response;
use tauri::webview::InvokeRequest;
use tauri::Manager;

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

#[test]
fn serve_headless_boots_and_dispatches_without_display() {
    let tmp = tempfile::tempdir().expect("tempdir");
    isolate_env(tmp.path());

    let app = codemux_lib::build_headless_app()
        .expect("headless serve app should build without a display");
    let webview = app
        .get_webview_window("main")
        .expect("headless serve app should expose an in-memory \"main\" webview");

    let response = get_ipc_response(
        &webview,
        InvokeRequest {
            cmd: "get_app_state".into(),
            callback: CallbackFn(0),
            error: CallbackFn(1),
            // Reuse the webview's own local origin so ACL resolves exactly as
            // a desktop-initiated invoke of the same command would.
            url: webview.url().expect("webview url"),
            body: json!({}).into(),
            headers: Default::default(),
            invoke_key: app.handle().invoke_key().to_string(),
        },
    )
    .expect("get_app_state should dispatch Ok in headless serve mode");

    let snapshot: Value = match response {
        InvokeResponseBody::Json(s) => serde_json::from_str(&s).expect("valid JSON response"),
        InvokeResponseBody::Raw(bytes) => panic!("expected JSON response, got raw bytes: {bytes:?}"),
    };
    assert!(
        snapshot.get("workspaces").is_some(),
        "get_app_state snapshot should carry a workspaces field, got: {snapshot}"
    );

    let index = app.asset_resolver().get("index.html".into());
    if !cfg!(debug_assertions) {
        assert!(
            index.is_some(),
            "release build should serve the embedded frontend index.html"
        );
    }
}
