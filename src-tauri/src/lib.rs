use tauri::{Emitter, Listener, Manager};
#[cfg(test)]
extern crate self as codemux_lib;

#[cfg(test)]
mod desktop_layout_tests;

/// Subdirectory name used under XDG config/data dirs for all Codemux state
/// (sqlite db, auth tokens, scrollback, presets, etc.). Debug builds use a
/// distinct name so a locally-running dev build keeps its sessions, auth,
/// and synced state fully isolated from the installed release build.
#[cfg(debug_assertions)]
pub const APP_DIR_NAME: &str = "codemux-dev";
#[cfg(not(debug_assertions))]
pub const APP_DIR_NAME: &str = "codemux";

pub mod agent_capability;
pub mod active_workspace_persistence;
pub mod agent_context;
pub mod agent_control;
pub mod agent_provider;
pub mod ai;
pub mod auth;
pub mod automations;
pub mod automations_sync;
pub mod branch_name;
pub mod bundled_sidecar;
pub mod json_rpc_child;
pub mod local_session_import;
pub mod mcp_cleanup;
pub mod mcp_server;
pub mod mcp_connector;
pub mod agent_browser;
pub mod browser_stream_bridge;
pub mod browser_viewport;
pub mod cli;
pub mod checkout_claims;
pub mod claude_env;
pub mod claude_plugin;
pub mod commands;
pub mod database;
pub mod delegation;
pub mod desktop;
pub mod config;
pub mod config_file;
pub mod git;
pub mod git_provider;
pub mod github;
pub mod github_budget;
pub mod github_cache;
pub mod control;
pub mod control_identity;
pub mod diagnostics;
pub mod dialog_fallback;
pub mod dialog_preflight;
pub mod app_logs;
pub mod doctor;
pub mod execution;
pub mod indexing;
pub mod jobs;
pub mod mcp;
pub mod memory;
pub mod notifications;
pub mod observability;
pub mod os_input;
pub mod owner_auth;
pub mod plugins;
pub mod ports;
pub mod presets;
pub mod private_dir;
pub mod provider_accounts;
pub mod project;
// The PTY daemon is Unix-only for now. Windows builds get the in-process
// PTY path with zero regression (the `daemon_path_viable()` gate in
// `terminal/mod.rs` returns false on non-Unix and we never touch this
// module from any code path).
#[cfg(unix)]
pub mod pty_daemon;
#[cfg(unix)]
pub mod remote;
#[path = "remote/tasks/types.rs"]
pub mod remote_task_protocol;
// SSH transport for the cloud-push feature. Unix-only — relies on
// the system `ssh` + `scp` binaries (with the user's existing
// `~/.ssh/config`, agent, and known_hosts).
#[cfg(unix)]
pub mod ssh;
mod ssh_policy;
pub mod resource_metrics;
pub mod scripts;
pub mod scrollback;
pub mod secrets;
pub mod skills;
pub mod skills_sync;
pub mod session_adapters;
pub mod settings_sync;
mod sync_guard;
pub mod hosts_sync;
pub mod hosts_status;
pub mod fs_size;
#[cfg(unix)]
pub mod hosts_upgrade;
pub mod hosts_inventory;
pub mod workspace_paths;
#[cfg(windows)]
mod windows_file_id;
pub mod workspace_service;
pub mod project_identity;
pub mod workspaces_sync;
pub mod worktree_cleanup;
pub mod workflows;
pub mod state;
pub mod hooks;
pub mod stream_input;
pub mod terminal;
#[cfg(test)]
pub(crate) mod test_isolation;
pub mod utility_ai;
pub mod trace;
pub mod turn_diff;
pub mod webview_tuning;
#[cfg(target_os = "linux")]
mod precise_wheel;
pub mod webview_recovery;
pub mod vscode_marketplace;
pub mod web_remote;
pub mod environments;
pub mod pr_watch;

#[derive(Clone, Copy, PartialEq, Eq, Debug)]
pub enum AppMode {
    Gui,
    ServeHeadless,
}

pub fn app_mode<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> AppMode {
    app.try_state::<AppMode>()
        .map(|state| *state.inner())
        .unwrap_or(AppMode::Gui)
}

pub fn ensure_gui_mode<R: tauri::Runtime>(app: &tauri::AppHandle<R>) -> Result<(), String> {
    if app_mode(app) == AppMode::Gui {
        Ok(())
    } else {
        Err("not available in headless serve mode".to_string())
    }
}

fn save_window_state<R: tauri::Runtime>(handle: &tauri::AppHandle<R>) {
    let db: tauri::State<'_, database::DatabaseStore> = handle.state();
    if let Some(w) = handle.get_webview_window("main") {
        let sf = w.scale_factor().unwrap_or(1.0);

        if let Ok(size) = w.outer_size() {
            let lw = size.width as f64 / sf;
            let lh = size.height as f64 / sf;

            let fills_monitor = w
                .current_monitor()
                .ok()
                .flatten()
                .map_or(false, |m| {
                let mw = m.size().width as f64 / sf;
                let mh = m.size().height as f64 / sf;
                lw + 100.0 >= mw && lh + 100.0 >= mh
            });

            if fills_monitor {
                db.delete_ui_state("window_width").ok();
                db.delete_ui_state("window_height").ok();
            } else {
                db.set_ui_state("window_width", &lw.to_string()).ok();
                db.set_ui_state("window_height", &lh.to_string()).ok();
            }
        }

        if let Ok(pos) = w.outer_position() {
            let lx = (pos.x as f64 / sf) as i32;
            let ly = (pos.y as f64 / sf) as i32;
            db.set_ui_state("window_x", &lx.to_string()).ok();
            db.set_ui_state("window_y", &ly.to_string()).ok();
        }
    }
}

/// Repaint the native window behind the webview.
///
/// `tauri.conf.json` can only state one `backgroundColor`, and it is what the
/// OS paints from the moment the window maps until the webview hands over its
/// first frame. That default is Graphite's near-black, so a user on a light
/// palette got a black flash on every launch. The frontend calls this as soon
/// as a theme is applied (`applyTheme` → `syncWindowBackground`), which for a
/// persisted theme is during the first mount. This changes the current
/// window only; before that first mount, a new process still uses the
/// configured default background.
///
/// This sets both the native window and the webview's own base color, so the
/// native fill matches the palette once the frontend applies it.
#[tauri::command]
fn set_window_background<R: tauri::Runtime>(
    app: tauri::AppHandle<R>,
    color: String,
) -> Result<(), String> {
    let (r, g, b) = parse_hex_rgb(&color).ok_or_else(|| format!("not a #rrggbb color: {color}"))?;
    let Some(window) = app.get_webview_window("main") else {
        return Ok(());
    };
    window
        .set_background_color(Some(tauri::window::Color(r, g, b, 255)))
        .map_err(|e| e.to_string())
}

fn parse_hex_rgb(value: &str) -> Option<(u8, u8, u8)> {
    let hex = value.strip_prefix('#')?;
    if !hex.bytes().all(|byte| byte.is_ascii_hexdigit()) {
        return None;
    }
    let expanded;
    let hex = match hex.len() {
        3 => {
            expanded = hex.chars().flat_map(|c| [c, c]).collect::<String>();
            expanded.as_str()
        }
        6 => hex,
        _ => return None,
    };
    Some((
        u8::from_str_radix(&hex[0..2], 16).ok()?,
        u8::from_str_radix(&hex[2..4], 16).ok()?,
        u8::from_str_radix(&hex[4..6], 16).ok()?,
    ))
}

#[cfg(test)]
mod window_background_tests {
    use super::parse_hex_rgb;

    #[test]
    fn accepts_hex_and_rejects_malformed_colors_without_panicking() {
        assert_eq!(parse_hex_rgb("#abc"), Some((170, 187, 204)));
        assert_eq!(parse_hex_rgb("#12ABef"), Some((18, 171, 239)));
        for invalid in ["#aé", "#€abc", "#zzzzzz", "#12345", "123456"] {
            assert_eq!(parse_hex_rgb(invalid), None);
        }
    }
}

pub(crate) fn workspace_pr_rows(
    prs: Vec<crate::github::SourcedPr>,
) -> Vec<crate::state::WorkspacePr> {
    prs.into_iter()
        .map(|entry| crate::state::WorkspacePr {
            number: entry.pr.number,
            state: entry.pr.display_state(),
            url: entry.pr.url,
            head_branch: entry.pr.head_branch,
            base_branch: entry.pr.base_branch,
            source: Some(entry.source),
            checkout_branch: entry.checkout_branch,
        })
        .collect()
}

fn publish_workspace_pr_batch(
    state: &state::AppStateStore,
    targets: &[state::WorkspacePrLookup],
    results: Vec<Result<Vec<github::SourcedPr>, String>>,
) -> (bool, usize) {
    if results.len() != targets.len() {
        return (false, 0);
    }
    let mut changed = false;
    let mut refreshed = 0;
    for (target, lookup) in targets.iter().zip(results) {
        if let Err(error) = &lookup {
            eprintln!(
                "[codemux::pr-poll] workspace PR lookup failed for {}: {error}",
                target.workspace_id
            );
        }
        let outcome = github::workspace_prs_outcome(lookup);
        if !matches!(outcome, github::WorkspacePrsOutcome::Preserve) {
            refreshed += 1;
        }
        changed |= state.publish_workspace_pr_lookup(target, outcome);
    }
    (changed, refreshed)
}

#[cfg(test)]
mod pr_publication_wiring_tests {
    use super::*;

    fn rows(number: u32) -> Vec<github::SourcedPr> {
        vec![github::SourcedPr {
            pr: serde_json::from_value(serde_json::json!({
                "number": number, "state": "OPEN", "title": "Synthetic PR",
                "url": format!("https://example.test/pr/{number}"), "head_branch": "fixture",
            }))
            .unwrap(),
            source: github::PrSource::Branch,
            checkout_branch: Some("fixture".into()),
        }]
    }

    fn delayed_batch(clear: bool) {
        let store = std::sync::Arc::new(state::AppStateStore::default());
        store.clear_workspaces();
        let a = store.create_workspace().0;
        let b = store.create_workspace().0;
        store.update_workspace_cwd(&a, "/synthetic/a".into());
        store.update_workspace_cwd(&b, "/synthetic/b".into());
        let targets = store.workspace_pr_poll_lookups();
        let (done_tx, done_rx) = std::sync::mpsc::channel();
        let (release_tx, release_rx) = std::sync::mpsc::channel();
        let worker = store.clone();
        let batch = std::thread::spawn(move || {
            let answer_a = Ok(rows(10));
            done_tx.send(()).unwrap();
            release_rx.recv().unwrap();
            publish_workspace_pr_batch(&worker, &targets, vec![answer_a, Ok(rows(20))])
        });
        done_rx.recv().unwrap();
        let fresh = store.begin_workspace_pr_refresh(&a).unwrap();
        store.publish_workspace_pr_lookup(
            &fresh,
            if clear {
                github::WorkspacePrsOutcome::Clear
            } else {
                github::WorkspacePrsOutcome::Write(rows(11))
            },
        );
        release_tx.send(()).unwrap();
        let (changed, _) = batch.join().unwrap();
        assert!(changed, "unrelated B still opens the emit gate");
        let snapshot = store.snapshot();
        let ws_a = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == a)
            .unwrap();
        let expected = if clear { None } else { Some(11) };
        assert_eq!(ws_a.pr_number, expected);
        assert_eq!(ws_a.prs.first().map(|p| p.number), expected);
        let ws_b = snapshot
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == b)
            .unwrap();
        assert_eq!(ws_b.pr_number, Some(20));
        assert_eq!(ws_b.prs[0].number, 20);
    }

    #[test]
    fn actual_batch_publication_delayed_b_refuses_old_a_write() {
        delayed_batch(false);
    }

    #[test]
    fn actual_batch_publication_delayed_b_refuses_old_a_clear() {
        delayed_batch(true);
    }

    #[test]
    fn actual_batch_preserve_bad_count_and_emit_gate() {
        let store = state::AppStateStore::default();
        store.clear_workspaces();
        let id = store.create_workspace().0;
        let targets = store.workspace_pr_poll_lookups();
        assert_eq!(
            publish_workspace_pr_batch(&store, &targets, vec![]),
            (false, 0)
        );
        assert_eq!(
            publish_workspace_pr_batch(&store, &targets, vec![Err("fixture unavailable".into())]),
            (false, 0)
        );
        assert_eq!(
            publish_workspace_pr_batch(&store, &targets, vec![Ok(rows(11))]),
            (true, 1)
        );
        assert_eq!(
            publish_workspace_pr_batch(&store, &targets, vec![Ok(rows(11))]),
            (false, 1)
        );
        assert_eq!(
            publish_workspace_pr_batch(&store, &targets, vec![Ok(vec![])]),
            (true, 1)
        );
        assert_eq!(
            publish_workspace_pr_batch(&store, &targets, vec![Ok(vec![])]),
            (false, 1)
        );
        assert!(store
            .snapshot()
            .workspaces
            .iter()
            .find(|w| w.workspace_id.0 == id)
            .unwrap()
            .prs
            .is_empty());
    }

    #[test]
    fn actual_callers_capture_before_io_and_use_guarded_publication() {
        let source = include_str!("lib.rs");
        let source = &source[source.rfind("pub fn run() {").unwrap()..];
        let (_, poll) = source
            .split_once("= pr_handle.state();")
            .expect("PR poll setup");
        let (poll, _) = poll
            .split_once("state::schedule_emit_app_state(&pr_handle);")
            .expect("PR poll publication");
        let poll: String = poll.chars().filter(|c| !c.is_whitespace()).collect();
        let capture = poll
            .find("letworkspaces=state.workspace_pr_poll_lookups();")
            .unwrap();
        assert!(capture < poll.find("spawn_blocking").unwrap());
        assert!(poll.contains("publish_workspace_pr_batch(&state"));
        assert!(poll.contains("state.publish_workspace_pr_lookup("));
        assert!(!poll.contains("state.update_workspace_prs("));
        let (_, command) = include_str!("commands/github.rs")
            .split_once("pub async fn refresh_workspace_pr<")
            .expect("workspace PR refresh command");
        let (refresh, _) = command.split_once("\n}").expect("end of refresh command");
        assert!(refresh
            .lines()
            .any(|line| line.trim_start().starts_with("refresh_workspace_pr_with_lookup(")));
    }
}

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    control_identity::scrub_inherited_agent_identity();
    diagnostics::record_startup_milestone("startup.run-enter");
    // Set WebKitGTK env vars before any GTK/Tauri initialization.
    //
    // Renderer transport: `webview_tuning::configure_renderer_env` sets
    // WEBKIT_DMABUF_RENDERER_FORCE_SHM=1, which keeps accelerated compositing
    // (and WebKit's threaded scrolling) enabled while routing the final
    // compositor buffer handoff through shared memory. That avoids the
    // "Error 71 (Protocol error) dispatching to Wayland display" crash on
    // dual-GPU systems and the "Could not create GBM EGL display" failure on
    // some driver stacks — both come from the hardware/GBM buffer transport
    // this removes — without the app-wide scroll jank the old
    // WEBKIT_DISABLE_DMABUF_RENDERER + WEBKIT_DISABLE_COMPOSITING_MODE pair
    // caused by forcing CPU rendering (~56 ms per scroll frame vs ~16 ms
    // accelerated). See WebKit bug 280210. Any of those three env vars set by
    // the user wins (`WEBKIT_DMABUF_RENDERER_FORCE_SHM=0` is WebKit's own
    // opt-out), and a crash sentinel falls back to the legacy compatibility
    // flags on hardware where accelerated startup keeps dying. Renderer vars
    // inherited from a parent Codemux terminal are scrubbed first so they are
    // not mistaken for a user override; `CODEMUX_WEBKIT_COMPAT=1` is the
    // explicit opt-in to the legacy CPU renderer.
    //
    // GDK_BACKEND: forces Wayland-native when available, preventing XWayland fallback
    // (which triggers unintended Hyprland window rules on AppImage builds).
    #[cfg(target_os = "linux")]
    let track_renderer_startup = {
        webview_tuning::configure_gdk_backend_env();
        webview_tuning::configure_renderer_env()
    };

    #[cfg(debug_assertions)]
    {
        use std::time::SystemTime;
        let start = SystemTime::now()
            .duration_since(SystemTime::UNIX_EPOCH)
            .unwrap()
            .as_secs();
        crate::diagnostics::stderr_line(&format!(
            "[DEBUG] codemux_lib::run() started at timestamp: {}",
            start
        ));
    }

    // Single-instance guard is GUI-only and must initialize first so a
    // duplicate launch is intercepted before any window is created.
    // Registered here on the concrete Wry builder (rather than inside
    // `build_core_app`) to preserve its historical first-plugin position;
    // the headless serve app never registers it (its callback drives
    // windows, which do not exist headless).
    let builder = tauri::Builder::default().plugin(tauri_plugin_single_instance::init(
        |app, args, cwd| {
            crate::diagnostics::stderr_line(&format!(
                "[codemux::single-instance] Duplicate launch redirected args={args:?} cwd={}",
                cwd
            ));
            #[cfg(debug_assertions)]
            {
                crate::diagnostics::native_startup_breadcrumb(&format!(
                    "[{}] component=single_instance event=redirected_duplicate args={:?} cwd={}",
                    chrono::Local::now().format("%s"),
                    args,
                    cwd
                ));
            }
            if let Some(window) = app.get_webview_window("main") {
                let _ = window.show();
                let _ = window.set_focus();
            }
        },
    ));

    let app = build_core_app(builder, AppMode::Gui, None)
        .build(app_context())
        .unwrap_or_else(|error| {
            diagnostics::stderr_line(&format!("[codemux] Desktop startup failed: {error}"));
            std::process::exit(1);
        });
    #[cfg(target_os = "linux")]
    if track_renderer_startup {
        webview_tuning::arm_renderer_startup();
    }
    app.run(
        |app, event| {
            if let tauri::RunEvent::Exit = event {
                mcp_connector::listener::stop(app);
                let _ = tauri::async_runtime::block_on(async {
                    tokio::time::timeout(
                        std::time::Duration::from_secs(3),
                        app.state::<plugins::platform_transport::PluginPlatformState>().shutdown(),
                    )
                    .await
                });
                tauri::async_runtime::block_on(
                    app.state::<plugins::host::PluginHostState>().shutdown(),
                );
                commands::queued_turns::mark_exiting();
                commands::restart_resume::on_exit(app);
                if let Some(coordinator) = app.try_state::<delegation::coordinator::Coordinator>() {
                    if let Err(error) = tauri::async_runtime::block_on(coordinator.shutdown()) {
                        log::error!("Delegation shutdown could not join its owners: {error}");
                    }
                }
                // Tauri may exit without dropping managed state. Close admission
                // and await the owned OpenCode direct child before other cleanup.
                if let Err(error) = tauri::async_runtime::block_on(
                    app.state::<std::sync::Arc<
                        crate::agent_provider::opencode::OpenCodeServerManager,
                    >>()
                    .shutdown(),
                ) {
                    eprintln!("[codemux::opencode] shutdown incomplete: {error}");
                }
                tauri::async_runtime::block_on(
                    app.state::<commands::side_chat::SideChatStore>()
                        .shutdown_all(&app.state::<database::DatabaseStore>()),
                );
                #[cfg(unix)]
                let _ = tauri::async_runtime::block_on(async {
                    tokio::time::timeout(std::time::Duration::from_secs(3), ssh::shutdown_all())
                        .await
                });
                if let Err(error) = tauri::async_runtime::block_on(
                    app.state::<commands::workflows::WorkflowState>().shutdown(),
                ) {
                    eprintln!("[codemux::workflows] shutdown incomplete: {error}");
                }
                if let Err(error) =
                    state::finish_layout_persistence(&app.state::<state::AppStateStore>())
                {
                    eprintln!("[codemux::state] Failed to persist layout state on exit: {error}");
                }
                if let Err(error) = active_workspace_persistence::finish_persistence(app) {
                    eprintln!("[codemux::selection] shutdown flush failed: {error}");
                }
                // A graceful run-loop exit is not a renderer crash: disarm the
                // renderer crash sentinel even when the main window never
                // finished a page load (e.g. the app was quit mid-startup).
                // Ownership-gated inside, so the sticky compatibility
                // fallback stays sticky.
                webview_tuning::mark_clean_exit();
                agent_browser::kill_stream_daemons();
                drop(app.state::<StartupLayout>().ownership.lock().unwrap().take());
            }
        },
    );
}

/// Run the headless `codemux serve` web-remote server on the main thread.
/// Boots the full backend on `MockRuntime`, binds the web-remote server
/// through the shared enable path, prints a pairing QR + link, and blocks
/// until SIGINT / SIGTERM. Dispatched from `main` (not `maybe_run_cli`)
/// because it is a long-lived foreground process, not a control round-trip.
pub fn run_serve(opts: web_remote::serve::ServeOptions) -> Result<(), String> {
    web_remote::serve::run_serve(opts)
}

/// Include the embedded-asset context exactly once. The context (which
/// embeds the entire frontend bundle into the binary) is generated by
/// build.rs via `tauri_build::CodegenContext`; including it in a single
/// generic function (rather than at each `.build()` site) keeps the assets
/// from being embedded twice. It expands to a generic `Context<R>`, so both
/// the Wry GUI app and the MockRuntime headless app share this one copy.
fn app_context<R: tauri::Runtime>() -> tauri::Context<R> {
    tauri::tauri_build_context!()
}

struct StartupLayout {
    snapshot: std::sync::Mutex<Option<state::AppStateSnapshot>>,
    ownership: std::sync::Mutex<Option<std::fs::File>>,
}

fn core_startup_plugin<R: tauri::Runtime>(
    mode: AppMode,
    headless_layout: Option<state::AppStateSnapshot>,
) -> tauri::plugin::TauriPlugin<R> {
    tauri::plugin::Builder::new("core-startup")
        .setup(move |app, _| {
            let (ownership, snapshot) = match mode {
                AppMode::Gui => {
                    let lock = state::acquire_layout_lock().map_err(std::io::Error::other)?;
                    if control::control_server_is_running() {
                        return Err(std::io::Error::other(
                            "Another Codemux backend is already using the control endpoint.",
                        )
                        .into());
                    }
                    let snapshot =
                        state::load_persisted_state_checked().map_err(std::io::Error::other)?;
                    (Some(lock), snapshot)
                }
                AppMode::ServeHeadless => (None, headless_layout),
            };
            app.manage(state::AppStateStore::default());
            app.manage(StartupLayout {
                snapshot: std::sync::Mutex::new(snapshot),
                ownership: std::sync::Mutex::new(ownership),
            });
            app.manage(database::init_database().unwrap_or_else(|error| {
                eprintln!("[codemux] WARNING: Database init failed: {error}. Using in-memory fallback.");
                database::DatabaseStore::new_in_memory()
            }));
            app.state::<std::sync::Arc<agent_provider::opencode::OpenCodeServerManager>>()
                .set_background_compaction(commands::database::background_compaction(
                    &app.state::<database::DatabaseStore>(),
                ));
            app.manage(commands::workflows::WorkflowState::open_default());
            app.manage(observability::load_observability_store());
            app.manage(session_adapters::AdapterState::new());
            app.manage(agent_browser::AgentBrowserManager::new_with_cleanup());
            app.manage(browser_stream_bridge::BrowserStreamBridge::default());
            Ok(())
        })
        .build()
}

fn build_core_app<R: tauri::Runtime>(
    builder: tauri::Builder<R>,
    mode: AppMode,
    headless_layout: Option<state::AppStateSnapshot>,
) -> tauri::Builder<R> {
    let builder = if mode == AppMode::ServeHeadless {
        builder
            .manage(web_remote::serve::ShutdownAdmission::default())
            .manage(web_remote::serve::ServeShutdown::default())
    } else {
        builder
    };
    let web_remote_state = web_remote::WebRemoteState::default();
    let web_remote_channel_router = web_remote_state.channel_router();

    let builder = builder
        .plugin(core_startup_plugin(mode, headless_layout))
        .manage(mode)
        .manage(plugins::commands::PluginsState::default())
        .manage(plugins::platform_transport::PluginPlatformState::default())
        // Live per-host reachability for the Devices page. Filled by
        // `hosts_inventory` (Unix only); on Windows every host reads as
        // never probed. The persisted facts (last seen, disk) live on
        // the `hosts` rows themselves, so nothing needs seeding here.
        .manage(hosts_status::HostStatusStore::default())
        .manage(commands::usage::PlanQuotaStore::default())
        .manage(commands::side_chat::SideChatStore::default())
        .manage(indexing::ProjectIndexStore::default())
        .manage(terminal::PtyState::default())
        .manage(resource_metrics::ResourceMonitorState::default())
        .manage(scrollback::ScrollbackCache::default())
        .manage(auth::AuthState::default())
        .manage(commands::database::ProjectScriptsReviews::default())
        .manage(skills_sync::SyncEngine::new())
        .manage(commands::agent_chat::ProviderRegistry::new())
        .manage(agent_control::NativeControlState::default())
        // Per-thread live event channels for the chat pane: each
        // mounted pane attaches a tauri::ipc::Channel keyed by
        // thread_id; forward_event routes that thread's runtime
        // events (incl. the content_delta token stream) to it instead
        // of broadcasting on the global event bus. See issue #75.
        .manage(commands::agent_chat::AgentChatChannelRegistry::default())
        .manage(commands::agent_chat::GrokUsageLedgerBridge::default())
        .manage(commands::agent_chat::SubagentTracker::default())
        .manage(commands::agent_chat::RunActivityTracker::default())
        .manage(commands::delegation::DelegationState::default())
        .manage(std::sync::Arc::new(
            crate::agent_provider::opencode::OpenCodeServerManager::new(),
        ))
        .manage(std::sync::Arc::new(
            crate::agent_provider::codex::capabilities::CodexCapabilityCache::new(),
        ))
        .manage(std::sync::Arc::new(
            crate::agent_provider::cursor::capabilities::CursorCapabilityCache::new(),
        ))
        .manage(std::sync::Arc::new(
            crate::agent_provider::grok::capabilities::GrokCapabilityCache::new(),
        ))
        .manage(std::sync::Arc::new(
            crate::agent_provider::antigravity::capabilities::AntigravityCapabilityCache::new(),
        ))
        .manage(std::sync::Arc::new(
            crate::agent_provider::acp::slash_commands::AcpSlashCommandCache::new(),
        ))
        .manage(std::sync::Arc::new(
            crate::agent_provider::claude::capabilities::ClaudeCapabilityCache::new(),
        ))
        .manage(std::sync::Arc::new(
            crate::agent_provider::claude::slash_commands::ClaudeSlashCommandCache::new(),
        ))
        // MCP runtime registry. `agent_chat_start_session` reads this
        // via `app.state::<McpRegistry>()` to lazily prime servers
        // before launching a chat, and the `commands::mcp::*` Tauri
        // commands take it via `State<'_, McpRegistry>`. Registering
        // it here is mandatory — without `.manage()` the first
        // `state()` call panics with "state() called before manage()".
        .manage(mcp::registry::McpRegistry::default())
        .manage(plugins::host::PluginHostState::default())
        .manage(skills::watcher::SkillsWatcherState::new())
        .manage(skills::inventory::SkillInventoryService::new())
        .manage(web_remote_state)
        .manage(std::sync::Arc::new(environments::EnvironmentStreams::default()))
        .manage(mcp_connector::McpConnectorState::default())
        // Reroute channel frames opened by a web-remote invoke to the
        // browser that opened them. Returns true only for server-allocated
        // channel ids (the router owns them); genuine desktop-webview
        // channels fall through to Tauri's default delivery.
        .channel_interceptor(move |_webview, callback, index, body| {
            web_remote_channel_router.route(callback.0, index, body)
        })
        .plugin(tauri_plugin_opener::init())
        .plugin(
            tauri_plugin_log::Builder::new()
                .level(log::LevelFilter::Warn)
                .level_for("codemux_lib::web_remote", log::LevelFilter::Info)
                .targets([
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::Stderr),
                    tauri_plugin_log::Target::new(tauri_plugin_log::TargetKind::LogDir {
                        file_name: Some(crate::app_logs::LOG_FILE_STEM.into()),
                    }),
                ])
                .max_file_size(2 * 1024 * 1024)
                .rotation_strategy(tauri_plugin_log::RotationStrategy::KeepOne)
                .build(),
        )
        .plugin(tauri_plugin_process::init());

    // Display-coupled plugins — skipped under headless serve, where no
    // window/clipboard/updater backend exists. The matching commands
    // (native dialogs, clipboard paste, updater) short-circuit via
    // `ensure_gui_mode` so a headless caller gets a clean Err instead of
    // reaching an unregistered plugin (which would panic). All three plugin
    // inits are generic over `R: Runtime`; they are gated by mode, not by
    // runtime, so the Wry GUI path registers them exactly as before.
    let mut builder = builder;
    if mode == AppMode::Gui {
        builder = builder
            .plugin(tauri_plugin_dialog::init())
            .plugin(tauri_plugin_updater::Builder::new().build())
            .plugin(tauri_plugin_clipboard_manager::init());
    }

    builder
        // Every finished page load configures precise wheel input and disables
        // WebKit's native animation. New windows and reloads share the default
        // app glide without a separate window-created hook.
        //
        // A finished load on the main window is also the app's first proof
        // that the webview came up, which clears the renderer crash sentinel
        // armed just before the run loop. `mode` is `Copy`, so the setup
        // closure below still captures it too.
        .on_page_load(move |webview, payload| {
            if matches!(payload.event(), tauri::webview::PageLoadEvent::Started) {
                if mode == AppMode::Gui && webview.label() == "main" {
                    webview_recovery::release_page_subscribers(webview.app_handle());
                    plugins::tap::set_enabled(false);
                    let app = webview.app_handle().clone();
                    let registry = app.state::<mcp::registry::McpRegistry>().inner().clone();
                    registry.invalidate_plugin_page();
                    app.state::<plugins::host::PluginHostState>().invalidate_page(registry.plugin_page_epoch());
                    tauri::async_runtime::spawn(async move { registry.clear_stale_plugin_servers(Some(&app)).await; });
                }
                return;
            }
            webview_tuning::apply_to_webview(webview);
            if mode == AppMode::Gui && webview.label() == "main" {
                let epoch = webview.app_handle().state::<mcp::registry::McpRegistry>().plugin_page_epoch();
                let _ = webview.eval(format!("window.__CODEMUX_PLUGIN_PAGE_EPOCH__ = {epoch}; window.dispatchEvent(new Event('codemux-plugin-page-ready'));"));
                diagnostics::record_startup_milestone("startup.main-page-loaded");
                webview_tuning::mark_startup_successful();
            }
        })
        .setup(move |app| {
            commands::chatgpt::install(app.handle());
            diagnostics::record_startup_milestone("startup.setup-enter");
            let resource_dir = app.handle().path().resource_dir().ok();
            if let Some(dir) = &resource_dir {
                crate::bundled_sidecar::set_resource_dir(dir.clone());
            }
            let acp = std::sync::Arc::new(agent_provider::custom_acp::GenericAcpProvider::new_with_mcp_registry(
                std::sync::Arc::new(commands::custom_acp::AppAcpStore(app.handle().clone())),
                Some(app.state::<mcp::registry::McpRegistry>().inner().clone()),
            ));
            let mut catalogs = acp.catalog_updates();
            let catalog_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    match catalogs.recv().await {
                        Ok(update) => { let _ = catalog_handle.emit("custom_acp_catalog_changed", update); }
                        Err(tokio::sync::broadcast::error::RecvError::Lagged(_)) => {
                            let _ = catalog_handle.emit("custom_acp_changed", ());
                        }
                        Err(tokio::sync::broadcast::error::RecvError::Closed) => break,
                    }
                }
            });
            app.manage(acp);
            tauri::async_runtime::spawn(
                commands::agent_chat::sweep_stale_staged_images(),
            );
            commands::reply_images::resume_pending(app.handle());

            #[cfg(debug_assertions)]
            {
                let pid = std::process::id();
                let startup_id =
                    std::env::var("CODEMUX_STARTUP_ID").unwrap_or_else(|_| "<unset>".into());
                crate::diagnostics::native_startup_breadcrumb(&format!(
                    "[{}] startup_id={} pid={} component=tauri event=setup_enter",
                    chrono::Local::now().format("%s"),
                    startup_id,
                    pid
                ));
            }

            // Migrate the pre-SQLite auth token at most once. The database
            // keeps a durable marker so a leftover file cannot restore a
            // session after sign-out.
            {
                let db: tauri::State<'_, database::DatabaseStore> = app.handle().state();
                let old_path = crate::auth::token_file_path();
                if let Err(error) = db.migrate_legacy_auth_token(&old_path) {
                    eprintln!("[auth] Could not finish legacy token migration: {error}");
                }

                let auth_state: tauri::State<'_, auth::AuthState> = app.handle().state();
                loop {
                    let (generation, record) = auth_state.session_snapshot(|| auth::load_auth_record(&db));
                    match record {
                        Some(record) if auth::is_token_expired(&record.stored.expires_at) => {
                            match auth_state.clear_session_if_current(&db, generation, &record, || ()) {
                                Ok(true) => break,
                                Ok(false) => continue,
                                Err(error) => {
                                    eprintln!("[auth] Failed to clear expired session at startup: {error}");
                                    auth_state.set_local_session(None);
                                    break;
                                }
                            }
                        }
                        record => {
                            if auth_state.commit_if_session_current(generation, || {
                                auth_state.set_local_session(record.as_ref().map(|record| &record.stored));
                            }).is_some() {
                                break;
                            }
                        }
                    }
                }
            }

            // Initialize presets from SQLite (must happen after database is managed)
            {
                let db: tauri::State<'_, database::DatabaseStore> = app.handle().state();
                app.manage(presets::PresetStoreState::new(&db));
            }

            let handle = app.handle().clone();
            let pending_layout_closes = handle.state::<database::DatabaseStore>()
                .pending_layout_closes().map_err(std::io::Error::other)?;
            #[cfg(unix)]
            let (mut pending_terminal_closes, daemon_shells) = {
                let db = handle.state::<database::DatabaseStore>();
                let daemon_closes = db.pending_daemon_closes().map_err(std::io::Error::other)?;
                let daemon_shells = db.daemon_shell_ownership().map_err(std::io::Error::other)?;
                (daemon_closes, daemon_shells)
            };
            #[cfg(unix)]
            let recovery_pending = state::layout_recovery_pending() || state::retained_layouts().unreadable;
            #[cfg(unix)]
            let has_local_fallbacks = handle.state::<database::DatabaseStore>()
                .has_local_terminal_fallbacks().map_err(std::io::Error::other)?;
            #[cfg(unix)]
            let has_local_restarts = handle.state::<database::DatabaseStore>()
                .has_pending_local_terminal_restarts().map_err(std::io::Error::other)?;
            #[cfg(unix)]
            let terminal_replacements = if has_local_restarts {
                handle.state::<database::DatabaseStore>()
                    .pending_terminal_replacements().map_err(std::io::Error::other)?
            } else {
                Vec::new()
            };
            // Track whether the persisted layout actually loaded. The
            // Windows orphan-cleanup gate below uses this to skip the
            // destructive `cleanup_orphan_scrollbacks(&[])` call after
            // a force-close cascade. See `scrollback::should_run_orphan_cleanup`
            // for the full failure-mode write-up.
            let mut layout_loaded = false;
            let startup_layout = app.state::<StartupLayout>().snapshot.lock().unwrap().take();
            if let Some(snapshot) = startup_layout {
                let mut stripped = state::strip_removed_workspaces_from_snapshot(snapshot);
                // The coalesced SQLite stream is authoritative for selection;
                // layout.json remains authoritative for the pane/layout body.
                // Ignore a stale id whose workspace was removed while closing.
                let db: tauri::State<'_, database::DatabaseStore> = handle.state();
                let persisted_active = db.get_ui_state("active_workspace");
                let restored_active = active_workspace_persistence::apply_restored_selection(
                    &mut stripped,
                    persisted_active.as_deref(),
                );
                if restored_active {
                    if let Some(workspace_id) = persisted_active.as_deref() {
                        active_workspace_persistence::seed_persisted(workspace_id);
                    }
                }
                let state: tauri::State<'_, state::AppStateStore> = handle.state();
                state.replace_snapshot(stripped);
                state.migrate_tabs_if_needed();
                state.migrate_project_roots();
                let protection_handle = handle.clone();
                std::thread::spawn(move || {
                    let state: tauri::State<'_, state::AppStateStore> = protection_handle.state();
                    state.backfill_workspace_protection();
                });
                layout_loaded = true;
                diagnostics::record_startup_milestone("startup.layout-restored");
            } else if mode == AppMode::Gui {
                let state: tauri::State<'_, state::AppStateStore> = handle.state();
                state.clear_workspaces();
            }
            {
                let state: tauri::State<'_, state::AppStateStore> = handle.state();
                let db: tauri::State<'_, database::DatabaseStore> = handle.state();
                if let Err(error) = state.recover_local_import_layout(&db).and_then(|ids| {
                    if ids.is_empty() {Ok(())} else {state.persist_local_import_layout(&db,&ids)}
                }) {log::warn!("Local import layout recovery remains pending: {error}");}
            }
            {
                let store = handle.state::<state::AppStateStore>();
                #[cfg(unix)]
                state::restore_terminal_replacements_and_layout_closes(
                    &store,
                    &terminal_replacements,
                    &pending_layout_closes,
                ).map_err(std::io::Error::other)?;
                #[cfg(windows)]
                state::restore_pending_layout_closes(&store, &pending_layout_closes).map_err(std::io::Error::other)?;
                let db = handle.state::<database::DatabaseStore>();
                for close in &pending_layout_closes {
                    if let Some(id) = close.closed_workspace_id() {
                        workspaces_sync::record_closed(&db, id).map_err(std::io::Error::other)?;
                    }
                }
                db.settle_startup_chat_history(&pending_layout_closes, &store.snapshot()).map_err(std::io::Error::other)?;
                #[cfg(unix)]
                if let Err(error) = state::persist_terminal_replacements(&store, &db, &terminal_replacements) {
                    log::warn!("Could not save replayed terminal replacements: {error}");
                }
            }
            #[cfg(unix)]
            if !recovery_pending && !daemon_shells.is_empty() {
                let orphaned = handle.state::<state::AppStateStore>().orphaned_daemon_shells(daemon_shells, &terminal_replacements);
                if !orphaned.is_empty() {
                    let db = handle.state::<database::DatabaseStore>();
                    if let Err(error) = db.journal_orphan_daemon_shells(&orphaned) {
                        log::error!("Could not journal orphaned daemon shells: {error}");
                    }
                    pending_terminal_closes.extend(orphaned);
                }
            }
            #[cfg(unix)]
            if !recovery_pending && (has_local_fallbacks || has_local_restarts) {
                let live = handle.state::<state::AppStateStore>().terminal_session_owners(&terminal_replacements);
                let db = handle.state::<database::DatabaseStore>();
                if has_local_fallbacks {
                    if let Err(error) = db.reconcile_local_terminal_fallbacks(&live) {
                        log::warn!("Could not prune orphaned local terminal fallback records: {error}");
                    }
                }
                if has_local_restarts {
                    match db.journal_orphan_local_terminal_restarts(&live) {
                        Ok(orphaned) => {
                            let mut known: std::collections::HashSet<_> =
                                pending_terminal_closes.iter().cloned().collect();
                            pending_terminal_closes.extend(orphaned.into_iter().filter(|close| known.insert(close.clone())));
                        }
                        Err(error) => log::warn!("Could not journal orphaned terminal restarts: {error}"),
                    }
                }
            }
            delegation::coordinator::install(app.handle()).map_err(std::io::Error::other)?;

            // Remove the MCP entries older builds wrote into workspace
            // folders and the home folder. Off the boot path; cheap to repeat.
            mcp_cleanup::schedule(&handle);

            {
                let state: tauri::State<'_, state::AppStateStore> = handle.state();
                let ws_ids: Vec<String> = state
                    .snapshot()
                    .workspaces
                    .iter()
                    .map(|w| w.workspace_id.0.clone())
                    .collect();

                let max_mb = settings_sync::load_cache()
                    .map(|s| s.session_restore.max_total_mb)
                    .unwrap_or(100);
                scrollback::cleanup_on_startup(
                    &scrollback::scrollback_base(),
                    layout_loaded,
                    state::layout_recovery_pending(),
                    &ws_ids,
                    max_mb as u64 * 1024 * 1024,
                );
            }

            // GUI-only display-coupled window wiring: size/position restore,
            // the save-on-close serialization handshake, and the Hyprland
            // file-dialog float rule. Headless serve has no real window to
            // size, position, save, or float, so the whole block is skipped
            // there.
            if mode == AppMode::Gui {
            webview_tuning::refresh_all(&handle);

            if let Some(window) = app.get_webview_window("main") {
                webview_recovery::install(&window);
            }

            {
                let db: tauri::State<'_, database::DatabaseStore> = handle.state();
                let saved_w = db.get_ui_state("window_width").and_then(|v| v.parse::<f64>().ok());
                let saved_h = db.get_ui_state("window_height").and_then(|v| v.parse::<f64>().ok());

                if let (Some(w), Some(h), Some(window)) = (saved_w, saved_h, app.get_webview_window("main")) {
                    let too_small = w < 200.0 || h < 200.0;
                    let fills_monitor = window.current_monitor().ok().flatten().map_or(false, |m| {
                        let sf = m.scale_factor();
                        let mw = m.size().width as f64 / sf;
                        let mh = m.size().height as f64 / sf;
                        w + 100.0 >= mw && h + 100.0 >= mh
                    });
                    if !too_small && !fills_monitor {
                        let _ = window.set_size(tauri::LogicalSize::new(w, h));
                    }
                }

                // Restore position, but only if it falls within a visible monitor.
                // Skips off-screen positions (e.g. second monitor was unplugged).
                // On Wayland set_position is a compositor no-op regardless.
                if let (Some(x), Some(y)) = (
                    db.get_ui_state("window_x").and_then(|v| v.parse::<i32>().ok()),
                    db.get_ui_state("window_y").and_then(|v| v.parse::<i32>().ok()),
                ) {
                    if let Some(window) = app.get_webview_window("main") {
                        let on_screen = window.available_monitors().map_or(false, |monitors| {
                            monitors.iter().any(|m| {
                                let sf = m.scale_factor();
                                let pos = m.position();
                                let sz = m.size();
                                let mx = (pos.x as f64 / sf) as i32;
                                let my = (pos.y as f64 / sf) as i32;
                                let mw = (sz.width as f64 / sf) as i32;
                                let mh = (sz.height as f64 / sf) as i32;
                                x >= mx && x < mx + mw && y >= my && y < my + mh
                            })
                        });
                        if on_screen {
                            let _ = window.set_position(tauri::LogicalPosition::new(x, y));
                        }
                    }
                }
            }

            {
                let close_handle = handle.clone();
                let close_in_progress = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
                if let Some(window) = app.get_webview_window("main") {
                    let cip = close_in_progress.clone();
                    window.on_window_event(move |event| {
                        if let tauri::WindowEvent::CloseRequested { api, .. } = event {
                            if cip.swap(true, std::sync::atomic::Ordering::AcqRel) {
                                return;
                            }

                            save_window_state(&close_handle);

                            let session_restore_enabled = {
                                let cache = settings_sync::load_cache();
                                cache
                                    .map(|s| s.session_restore.enabled)
                                    .unwrap_or(true)
                            };

                            if session_restore_enabled {
                                api.prevent_close();

                                let async_handle = close_handle.clone();
                                let async_cip = cip.clone();
                                tauri::async_runtime::spawn(async move {
                                    let _ = async_handle.emit("serialize-terminal-buffers", ());

                                    // Wait for the frontend to signal completion, or
                                    // timeout. The frontend emits
                                    // `scrollback-serialization-complete` when done.
                                    //
                                    // Timeout differs by platform: Linux/macOS IPC is
                                    // fast enough for 3 seconds to be comfortable. On
                                    // Windows, slower Tauri IPC + slower xterm
                                    // serialization for many panes can exceed 3s,
                                    // which silently truncates serialization and
                                    // leaves panes "fresh" on the next launch. 10s
                                    // gives enough headroom without making clean
                                    // closes feel sluggish.
                                    #[cfg(windows)]
                                    const SCROLLBACK_TIMEOUT_SECS: u64 = 10;
                                    #[cfg(not(windows))]
                                    const SCROLLBACK_TIMEOUT_SECS: u64 = 3;

                                    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
                                    let tx = std::sync::Arc::new(std::sync::Mutex::new(Some(tx)));

                                    let listen_handle = async_handle.clone();
                                    let listener = listen_handle.listen("scrollback-serialization-complete", move |_| {
                                        if let Some(tx) = tx.lock().unwrap().take() {
                                            let _ = tx.send(());
                                        }
                                    });

                                    let serialize_result = tokio::time::timeout(
                                        std::time::Duration::from_secs(SCROLLBACK_TIMEOUT_SECS),
                                        rx,
                                    ).await;

                                    async_handle.unlisten(listener);

                                    if serialize_result.is_err() {
                                        eprintln!(
                                            "[codemux::lib] Frontend scrollback serialization timed out after {SCROLLBACK_TIMEOUT_SECS}s — \
                                             cached scrollback may be incomplete on next launch"
                                        );
                                    }

                                    // Windows backend backstop: flush any cached
                                    // scrollback entries that the frontend didn't
                                    // drain before the timeout. Cached entries come
                                    // from panes that were unmounted during the
                                    // session (tab/workspace switches) and exist
                                    // only in memory until either the frontend
                                    // calls `flushScrollbackCache` (happy path) or
                                    // this backstop fires (timeout path).
                                    //
                                    // Idempotent: if the frontend already drained
                                    // the cache, this is a no-op (returns 0).
                                    //
                                    // Windows-only because the timeout fires in
                                    // practice only on Windows. Linux IPC is fast
                                    // enough that the frontend reliably completes
                                    // the serialization dance well within budget.
                                    #[cfg(windows)]
                                    {
                                        let cache: tauri::State<'_, scrollback::ScrollbackCache> = async_handle.state();
                                        let flushed = scrollback::flush_cache_to_disk(&cache);
                                        if flushed > 0 {
                                            eprintln!(
                                                "[codemux::lib] Backend backstop flushed {flushed} cached scrollback entries \
                                                 after frontend serialization (timeout or partial completion)"
                                            );
                                        }
                                    }

                                    let app_state: tauri::State<'_, state::AppStateStore> = async_handle.state();
                                    scrollback::refresh_stale_scrollback_metadata(&app_state);

                                    if let Err(error) = state::flush_persisted_state(&app_state) {
                                        eprintln!("[codemux::state] Failed to persist layout state on close: {error}");
                                    }
                                    if let Err(error) = active_workspace_persistence::flush_latest(&async_handle) {
                                        eprintln!("[codemux::selection] close flush failed: {error}");
                                    }

                                    if let Some(w) = async_handle.get_webview_window("main") {
                                        let _ = w.destroy();
                                    }

                                    async_cip.store(false, std::sync::atomic::Ordering::Release);
                                });
                            } else {
                                let app_state: tauri::State<'_, state::AppStateStore> = close_handle.state();
                                scrollback::refresh_stale_scrollback_metadata(&app_state);
                                if let Err(error) = state::flush_persisted_state(&app_state) {
                                    eprintln!("[codemux::state] Failed to persist layout state on close: {error}");
                                }
                                if let Err(error) = active_workspace_persistence::flush_latest(&close_handle) {
                                    eprintln!("[codemux::selection] close flush failed: {error}");
                                }
                            }
                        }
                    });
                }
            }

            }

            let observability: tauri::State<'_, observability::ObservabilityStore> = handle.state();
            observability.increment_metric("startup_count");
            observability.log("app", observability::LogLevel::Info, "Codemux startup".into(), vec![]);
            config::watch_theme_file(handle.clone());

            hooks::start_hook_server(app.handle().clone());
            // Register agent lifecycle hooks so the status dot tracks
            // working / needs-input / done. Claude Code always; Codex,
            // Gemini, OpenCode, and Pi only when their config dir already
            // exists (so we never create config for uninstalled tools).
            hooks::register_claude_code_hooks();
            hooks::register_codex_hooks();
            hooks::register_gemini_hooks();
            tauri::async_runtime::spawn(hooks::register_opencode_plugin());
            hooks::register_pi_extension();

            let _ = claude_plugin::local_plugin_dir();

            state::persist_pending_layout_closes(&handle, pending_layout_closes);
            #[cfg(unix)]
            {
                terminal::daemon_backed::resume_pending_daemon_closes(&handle, pending_terminal_closes);
            }
            terminal::spawn_missing_ptys(handle);

            // Warm up the PTY daemon connection. The daemon is now the
            // default for every PTY spawn (subject to graceful fallback
            // for Windows + circuit-breaker reasons — see
            // `terminal::daemon_path_viable`), so we eagerly adopt or
            // spawn it during setup so the first agent spawn doesn't pay
            // the spawn-detached latency on the critical path.
            //
            // Skipping the warmup when `CODEMUX_DISABLE_PTY_DAEMON=1` is
            // set lets a user kill the daemon entirely if a regression
            // ever ships and they need to roll back without uninstalling.
            #[cfg(unix)]
            {
                if std::env::var_os("CODEMUX_DISABLE_PTY_DAEMON").is_none() {
                    tauri::async_runtime::spawn(async move {
                        match pty_daemon::ensure_daemon().await {
                            Ok(_) => eprintln!("[codemux::pty_daemon] startup adoption ok"),
                            Err(error) => {
                                eprintln!(
                                    "[codemux::pty_daemon] startup adoption failed: {error} \
                                     (falling back to in-process PTYs)"
                                );
                            }
                        }
                    });
                }
            }

            {
                let app_state: tauri::State<'_, state::AppStateStore> = app.handle().state();
                let index_store: tauri::State<'_, indexing::ProjectIndexStore> = app.handle().state();
                if let Some((_, cwd)) = app_state.active_workspace_cwd() {
                    index_store.initialize_for_project(std::path::PathBuf::from(cwd));
                }
            }

            control::spawn_control_server(app.handle().clone());

            #[cfg(unix)]
            crate::hosts_upgrade::spawn(app.handle().clone());

            #[cfg(unix)]
            crate::hosts_inventory::spawn(app.handle().clone());

            crate::hosts_sync::spawn_startup_host_sync(app.handle().clone());

            // Resolve the bundled sidecar's Claude role and pin its path via
            // an env var so the adapters (which have no AppHandle access at
            // construction time) can find it. The other roles live in the
            // same binary (see `bundled_sidecar`) and need a role argument, so
            // their spawn sites resolve it from the resource dir recorded
            // here instead of a pinned path, which would be launched without
            // one. `resolve_sidecar` honors an already-set override, then Tauri's
            // resource dir (the per-target binary staged into the
            // `codemux-sidecar-*` resources glob for release builds), then — debug builds only —
            // the `src-tauri/binaries/` dev-tree copy that `npm run
            // tauri:dev` does not stage into the resource dir. Returns `None`
            // when the binary exists nowhere, leaving the provider slot empty
            // (provider_not_configured) rather than pinning a bad path.
            //
            // The bun --compile binary is huge (~110 MB) with the dynamic
            // section at offset 96 MB, which patchelf corrupts when run by
            // linuxdeploy during AppImage bundling. Shipping it as a resource
            // (usr/share/...) instead of an externalBin (usr/bin/) keeps it
            // out of linuxdeploy's scan path. See `tauri.conf.json` for the
            // mirror change.
            if let Some(sidecar) = agent_provider::claude::sidecar_path::resolve_sidecar(
                resource_dir.as_deref(),
            ) {
                std::env::set_var(
                    agent_provider::claude::sidecar_path::SIDECAR_PATH_ENV,
                    sidecar,
                );
            }

            {
                let observability: tauri::State<'_, observability::ObservabilityStore> =
                    app.handle().state();
                if observability.agent_chat_enabled() {
                    let registry_handle = app.handle().clone();
                    let acp = app.state::<std::sync::Arc<agent_provider::custom_acp::GenericAcpProvider>>().inner().clone();
                    tauri::async_runtime::spawn(async move {
                        let registry: tauri::State<
                            '_,
                            commands::agent_chat::ProviderRegistry,
                        > = registry_handle.state();

                        let mcp_registry: tauri::State<'_, mcp::registry::McpRegistry> =
                            registry_handle.state();
                        let mcp_registry = mcp_registry.inner().clone();

                        commands::delegation::drain_journal(&registry_handle);
                        mcp_registry.set_host_tools(std::sync::Arc::new(
                            mcp::registry::CompositeHostTools(vec![
                                std::sync::Arc::new(commands::delegation::DelegationHost::new(registry_handle.clone())),
                                std::sync::Arc::new(commands::workspace_launch::WorkspaceLaunchHost::new(registry_handle.clone())),
                                std::sync::Arc::new(commands::pr_watch::PrWatchHost::new(registry_handle.clone())),
                                std::sync::Arc::new(commands::secret_requests::SecretRequestHost::new(registry_handle.clone())),
                                std::sync::Arc::new(commands::async_questions::AsyncQuestionHost),
                                std::sync::Arc::new(agent_control::native::OrchestrationHost(registry_handle.clone())),
                                std::sync::Arc::new(plugins::platform_transport::PluginToolsHost(registry_handle.clone())),
                            ]),
                        ));

                        let mut claude_config =
                            agent_provider::claude::ClaudeProviderConfig::default();
                        claude_config.mcp_registry = Some(mcp_registry.clone());

                        match agent_provider::claude::ClaudeAgentProvider::new(
                            claude_config,
                        )
                        .await
                        {
                            Ok(provider) => {
                                registry
                                    .set_claude(std::sync::Arc::new(provider) as _)
                                    .await;
                            }
                            Err(error) => {
                                eprintln!(
                                    "[codemux::agent_chat] Claude provider init failed: {error}; \
                                     commands routing to it will return provider_not_configured"
                                );
                            }
                        }

                        let mut codex_config =
                            agent_provider::codex::CodexProviderConfig::default();
                        codex_config.mcp_registry = Some(mcp_registry.clone());
                        let codex =
                            agent_provider::codex::CodexAgentProvider::new_managed(codex_config);
                        registry
                            .set_codex(std::sync::Arc::new(codex) as _)
                            .await;

                        let acp_slash_commands: tauri::State<
                            '_,
                            std::sync::Arc<
                                agent_provider::acp::slash_commands::AcpSlashCommandCache,
                            >,
                        > = registry_handle.state();
                        let cursor =
                            agent_provider::cursor::CursorAgentProvider::new_with_slash_command_cache(
                                agent_provider::cursor::CursorProviderConfig {
                                    mcp_registry: Some(mcp_registry.clone()),
                                    ..Default::default()
                                },
                                acp_slash_commands.inner().clone(),
                            );
                        registry
                            .set_cursor(std::sync::Arc::new(cursor) as _)
                            .await;

                        let grok =
                            agent_provider::grok::GrokAgentProvider::new_with_slash_command_cache(
                                agent_provider::grok::GrokProviderConfig {
                                    mcp_registry: Some(mcp_registry.clone()),
                                    ..Default::default()
                                },
                                acp_slash_commands.inner().clone(),
                            );
                        registry
                            .set_grok(std::sync::Arc::new(grok) as _)
                            .await;

                        let antigravity =
                            agent_provider::antigravity::AntigravityAgentProvider::new_with_slash_command_cache(
                                agent_provider::antigravity::AntigravityProviderConfig {
                                    mcp_registry: Some(mcp_registry.clone()),
                                    ..Default::default()
                                },
                                acp_slash_commands.inner().clone(),
                            );
                        registry
                            .set_antigravity(std::sync::Arc::new(antigravity) as _)
                            .await;

                        let hermes = std::sync::Arc::new(agent_provider::hermes::HermesProvider::new_with_mcp_registry(
                            std::sync::Arc::new(agent_provider::hermes::binding::AppBindingStore(registry_handle.clone())),
                            Some(mcp_registry.clone()),
                        ));
                        registry_handle.manage(hermes.clone());
                        registry.set_hermes(hermes).await;

                        registry.set_acp(acp).await;

                        let opencode_manager: tauri::State<
                            '_,
                            std::sync::Arc<agent_provider::opencode::OpenCodeServerManager>,
                        > = registry_handle.state();
                        let mut opencode_config =
                            agent_provider::opencode::OpenCodeProviderConfig::default();
                        opencode_config.mcp_registry = Some(mcp_registry);
                        let opencode_provider =
                            agent_provider::opencode::OpenCodeAgentProvider::new(
                                opencode_manager.inner().clone(),
                                opencode_config,
                            );
                        registry
                            .set_opencode(std::sync::Arc::new(opencode_provider) as _)
                            .await;

                        // Bridge provider events to the frontend
                        // exactly once, after both providers have been
                        // injected (or attempted). spawn_event_bridge
                        // subscribes every registered provider in a
                        // fresh Tokio task each.
                        commands::agent_chat::spawn_event_bridge(registry_handle.clone())
                            .await;
                        agent_control::delivery::spawn(registry_handle.clone());
                        commands::agent_chat::spawn_stall_watchdog(
                            registry_handle.clone(),
                        )
                        .await;
                        // Usage-limit auto-resume: the single owner of every
                        // pending resume, so several windows or web-remote
                        // clients can never double-fire one.
                        commands::usage_resume::spawn_usage_resume_scheduler(
                            registry_handle.clone(),
                        )
                        .await;
                        commands::restart_resume::spawn_restart_resume(
                            registry_handle.clone(),
                        )
                        .await;
                        commands::delegation::spawn_sweep(registry_handle.clone());
                        pr_watch::spawn(registry_handle.clone());
                        plugins::platform_transport::start(registry_handle.clone());
                    });
                } else {
                    plugins::platform_transport::start(app.handle().clone());
                }
            }

            // Periodically refresh git info for the workspaces due this tick
            // (so non-active sidebar rows stay honest when agents switch
            // branches), plus provider/issue info for the active workspace only
            // (where hosting CLI calls are the expensive part and only the
            // visible row benefits from being up-to-date every 5s).
            //
            // Three properties keep this off the interaction path:
            //
            //  - **Tiered.** The active workspace refreshes every tick; the
            //    rest are spread across `GIT_SWEEP_STRIDE` ticks by list
            //    position, so a 79-workspace profile forks ~N/6 gathers per
            //    tick instead of N.
            //  - **Deduped.** Workspaces sharing a checkout gather once.
            //  - **Change-gated, twice.** Before forking anything for an
            //    inactive checkout, a `stat`-only fingerprint of its `.git`
            //    metadata (`jobs::repo_fingerprint`) is compared with the
            //    one from its last gather; an unchanged repo costs zero
            //    subprocesses. Because an edit to a tracked file never
            //    touches `.git`, the gate also forces a full gather on a
            //    slow, backing-off cadence (`jobs::SweepGate`) so a dirty
            //    badge on a background row is at most ~60 s stale while
            //    branch / ahead / behind stay exact. The active workspace
            //    is never gated. Then the snapshot emit happens only when a
            //    workspace's git/provider/issue metadata actually moved. An
            //    idle fleet costs zero serialise + IPC + render passes.
            //
            // Serial iteration on purpose — cost stays predictable — but the
            // git subprocesses run on the blocking pool so a slow disk can't
            // stall the Tokio worker that also drives in-flight IPC calls.
            // Skips the tick entirely when the main window is off screen.
            let git_handle = app.handle().clone();
            let workspace_status_singleflight =
                std::sync::Arc::new(jobs::SingleflightJob::default());
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(jobs::startup_jitter(std::time::Duration::from_secs(2))).await;
                let mut tick: u64 = 0;
                let mut sweep_gate = jobs::SweepGate::default();
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                    tick = tick.wrapping_add(1);

                    // Pause polling only when the sidebar is genuinely not
                    // on screen. `is_focused()` would wrongly pause when the
                    // window is visible on another Hyprland/KDE/Gnome
                    // workspace — users there still expect the sidebar to
                    // reflect live branch state. `is_minimized()` returning
                    // Err defaults to "treat as minimized" so we skip the
                    // tick rather than busy-loop on a broken window handle.
                    let window_active = git_handle
                        .get_webview_window("main")
                        .map(|w| {
                            let visible = w.is_visible().unwrap_or(false);
                            let minimized = w.is_minimized().unwrap_or(true);
                            visible && !minimized
                        })
                        .unwrap_or(false);
                    if !window_active {
                        continue;
                    }

                    let tick_started = std::time::Instant::now();
                    let state: tauri::State<'_, state::AppStateStore> = git_handle.state();
                    let mut all_workspaces: Vec<(String, String)> =
                        state.all_workspace_cwds().into_iter().collect();
                    all_workspaces.sort();
                    let active = state.active_workspace_cwd();

                    let mut gathered: std::collections::HashMap<
                        String,
                        commands::workspace::WorkspaceGitInfo,
                    > = std::collections::HashMap::new();
                    let steps = jobs::plan_git_sweep(
                        tick,
                        &all_workspaces,
                        active.as_ref().map(|(id, _)| id.as_str()),
                        jobs::GIT_SWEEP_STRIDE,
                    );
                    {
                        let live: std::collections::HashSet<&str> =
                            all_workspaces.iter().map(|(_, cwd)| cwd.as_str()).collect();
                        sweep_gate.retain(|cwd| live.contains(cwd));
                    }
                    let active_cwd = active.as_ref().map(|(_, cwd)| cwd.as_str());
                    for step in steps {
                        let mut gate_outcome = None;
                        let info = if step.gather {
                            let plan = sweep_gate
                                .plan(&step.cwd, active_cwd == Some(step.cwd.as_str()));
                            let path = std::path::PathBuf::from(&step.cwd);
                            let queued_at = std::time::Instant::now();
                            let gather = tokio::task::spawn_blocking(move || {
                                diagnostics::record_perf_timing(
                                    "background.git-sweep.queue-delay",
                                    queued_at.elapsed(),
                                );
                                jobs::gate_gather(
                                    &plan,
                                    &path,
                                    commands::workspace::gather_workspace_git_info,
                                )
                            })
                            .await;
                            let Ok(outcome) = gather else {
                                eprintln!(
                                    "[codemux::job] git gather failed for {}, keeping last values",
                                    step.cwd
                                );
                                continue;
                            };
                            let Some((_, info)) = &outcome.gathered else {
                                diagnostics::record_perf_timing(
                                    "background.git-sweep.skipped",
                                    std::time::Duration::ZERO,
                                );
                                sweep_gate.record(&step.cwd, &outcome, false);
                                continue;
                            };
                            diagnostics::record_perf_timing(
                                "background.git-sweep.gathered",
                                std::time::Duration::ZERO,
                            );
                            let info = info.clone();
                            gathered.insert(step.cwd.clone(), info.clone());
                            gate_outcome = Some(outcome);
                            info
                        } else {
                            match gathered.get(&step.cwd) {
                                Some(info) => info.clone(),
                                None => continue,
                            }
                        };
                        let delta = state.update_workspace_git_info_delta(
                            &step.workspace_id,
                            commands::workspace::git_delta_of(info),
                        );
                        if let Some(outcome) = &gate_outcome {
                            sweep_gate.record(&step.cwd, outcome, delta.is_some());
                        }
                        if let Some(delta) = delta {
                            state::emit_app_state_delta(&git_handle, delta);
                        }
                    }

                    // Provider classification and linked-issue refresh stay
                    // scoped to the active workspace. The dedicated five-minute PR
                    // poller below is the sole owner of PR association; doing
                    // the same network lookup here every 5s created competing
                    // writers and twice the CLI load.
                    //
                    // Everything that can touch git, the filesystem, or a
                    // provider trait runs in ONE blocking task. The generation
                    // gate prevents overlap: a task that outlives the 5s tick
                    // keeps the singleflight slot until it really exits, so
                    // the next tick cannot start a second one. Its result is
                    // NOT discarded for being slow — the provider's own hard
                    // deadline (`ISSUE_FETCH_TIMEOUT`, 10s) already bounds
                    // the work, and a `gh issue view` that takes 6s on a slow
                    // link is still the freshest answer we have. Throwing it
                    // away meant the linked-issue pill never updated on such
                    // a network, because every tick's result arrived "late".
                    // Staleness is guarded by content instead: `complete`
                    // publishes only for the owning generation, and the
                    // issue is written only if the workspace still links
                    // that number (the user may have unlinked it meanwhile).
                    //
                    // Soft budget, deliberately one polling period: past it
                    // the run is logged and counted as slow, never dropped.
                    // The hard bound is the provider's `ISSUE_FETCH_TIMEOUT`.
                    const WORKSPACE_STATUS_SLOW_WARN_AFTER: std::time::Duration =
                        std::time::Duration::from_secs(5);
                    if let Some((workspace_id, cwd)) = active {
                        let issue_number =
                            state.workspace_linked_issue_number(&workspace_id);
                        let path = std::path::PathBuf::from(&cwd);
                        if let Some(generation) = workspace_status_singleflight.request() {
                            let job = workspace_status_singleflight.clone();
                            let result_handle = git_handle.clone();
                            tauri::async_runtime::spawn(async move {
                                let started = std::time::Instant::now();
                                let queued_at = std::time::Instant::now();
                                let mut blocking = tokio::task::spawn_blocking(move || -> Result<_, String> {
                                    diagnostics::record_perf_timing(
                                        "background.workspace-status.queue-delay",
                                        queued_at.elapsed(),
                                    );
                                    let detected = git_provider::try_detect_provider(&path)?;
                                    let provider =
                                        git_provider::provider_for_detection(&detected);
                                    let issue = if let Some(number) = issue_number {
                                        if provider.is_implemented() && provider.cli_available() {
                                            Some(provider.get_issue(&path, number).map(|issue| {
                                                github::LinkedIssue {
                                                    number: issue.number,
                                                    title: issue.title,
                                                    state: issue.state,
                                                    labels: issue.labels,
                                                }
                                            }))
                                        } else {
                                            None
                                        }
                                    } else {
                                        None
                                    };
                                    Ok((detected, issue))
                                });

                                let joined = match tokio::time::timeout(
                                    WORKSPACE_STATUS_SLOW_WARN_AFTER,
                                    &mut blocking,
                                )
                                .await
                                {
                                    Ok(joined) => joined,
                                    Err(_) => {
                                        eprintln!(
                                            "[codemux::job] active workspace provider refresh exceeded {:?}; still waiting for the provider's own deadline",
                                            WORKSPACE_STATUS_SLOW_WARN_AFTER
                                        );
                                        diagnostics::record_perf_timing(
                                            "background.workspace-status.slow",
                                            std::time::Duration::ZERO,
                                        );
                                        blocking.await
                                    }
                                };
                                let elapsed = started.elapsed();
                                diagnostics::record_perf_timing(
                                    "background.workspace-status",
                                    elapsed,
                                );

                                let completed = job.complete(generation, || {
                                    let Ok(Ok((detected, issue))) = joined else {
                                        return;
                                    };
                                    let state: tauri::State<'_, state::AppStateStore> =
                                        result_handle.state();
                                    let mut changed = state.update_workspace_provider_kind(
                                        &workspace_id,
                                        git_provider::provider_kind_field(&detected),
                                    );
                                    if let Some(Ok(issue)) = issue {
                                        let still_linked = state
                                            .workspace_linked_issue_number(&workspace_id)
                                            == Some(issue.number);
                                        if still_linked {
                                            changed |=
                                                state.link_workspace_issue(&workspace_id, issue);
                                        } else {
                                            diagnostics::record_perf_timing(
                                                "background.workspace-status.stale-result",
                                                std::time::Duration::ZERO,
                                            );
                                        }
                                    }
                                    if changed {
                                        state::schedule_emit_app_state(&result_handle);
                                    }
                                });
                                if !completed {
                                    diagnostics::record_perf_timing(
                                        "background.workspace-status.stale-result",
                                        std::time::Duration::ZERO,
                                    );
                                }
                            });
                        } else {
                            diagnostics::record_perf_timing(
                                "background.workspace-status.overlap",
                                std::time::Duration::ZERO,
                            );
                        }
                    }

                    let tick_elapsed = tick_started.elapsed();
                    diagnostics::record_perf_timing("background.git-sweep", tick_elapsed);
                    let tick_ms = tick_elapsed.as_millis();
                    if tick_ms > 50 {
                        eprintln!("[codemux::perf::job] git-sweep tick={tick_ms}ms");
                    }
                }
            });

            // Periodically `git fetch` every workspace's remote so the 5s
            // read-only loop above can compare HEAD against fresh upstream
            // refs. Without this, `git rev-list --left-right HEAD...@{upstream}`
            // returns stale counts (typically 0/0) until something else
            // fetches, so the sidebar's ahead/behind arrows never light up
            // for commits pushed by teammates while Codemux is open.
            //
            // Runs at a coarser cadence (60s) than the read loop because
            // each fetch is a real network call. Each per-workspace fetch
            // is spawned independently with a 10s timeout so one slow or
            // offline remote can't stall the others. `GIT_TERMINAL_PROMPT=0`
            // prevents git from ever blocking on a credential prompt.
            // Errors are intentionally swallowed: repos without remotes,
            // transient offline state, and rejected creds are routine and
            // shouldn't pollute the log on every tick.

            let scheduler_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                {
                    let db: tauri::State<'_, database::DatabaseStore> =
                        scheduler_handle.state();
                    let ceiling = (chrono::Utc::now()
                        - chrono::Duration::hours(6))
                    .to_rfc3339();
                    let reconciled = db.reconcile_stale_runs(&ceiling);
                    if reconciled > 0 {
                        eprintln!(
                            "[codemux::scheduler] reconciled {reconciled} stale run(s)"
                        );
                    }
                }
                commands::automations::schedule_automations_sync(
                    scheduler_handle.clone(),
                );
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(
                    automations::scheduler::TICK_INTERVAL_SECS,
                ));
                ticker.tick().await;
                loop {
                    ticker.tick().await;
                    commands::automations::schedule_automations_sync(
                        scheduler_handle.clone(),
                    );
                    let fired: Vec<(
                        database::AutomationRecord,
                        database::AutomationRunRecord,
                    )> = {
                        let db: tauri::State<'_, database::DatabaseStore> =
                            scheduler_handle.state();
                        automations::scheduler::tick(&db, chrono::Utc::now(), true)
                            .into_iter()
                            .filter_map(|run| {
                                db.get_automation(run.automation_id)
                                    .map(|automation| (automation, run))
                            })
                            .collect()
                    };
                    for (automation, run) in fired {
                        if let Err(error) =
                            scheduler_handle.emit("automations://fire", &run)
                        {
                            eprintln!(
                                "[codemux::scheduler] failed to emit fire event: {error}"
                            );
                        }
                        tauri::async_runtime::spawn(
                            automations::executor::execute_run(
                                scheduler_handle.clone(),
                                automation,
                                run,
                            ),
                        );
                    }
                }
            });

            worktree_cleanup::spawn_sweeper(app.handle().clone());
            commands::secret_requests::spawn_sweeper();

            let sweep_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                const SWEEP_INTERVAL_SECS: u64 = 300;
                let mut ticker = tokio::time::interval(std::time::Duration::from_secs(
                    SWEEP_INTERVAL_SECS,
                ));
                ticker.tick().await;
                loop {
                    ticker.tick().await;

                    let manager: tauri::State<'_, agent_browser::AgentBrowserManager> =
                        sweep_handle.state();
                    let tracked = manager.session_keys().await;

                    let state: tauri::State<'_, state::AppStateStore> =
                        sweep_handle.state();
                    let live = state.live_agent_browser_session_names();

                    for name in agent_browser::orphaned_ws_sessions(&tracked, &live) {
                        eprintln!(
                            "[codemux::browser] sweep: closing orphaned agent-browser \
                             session {name} (owning workspace gone)"
                        );
                        if let Err(error) = manager.close(&name).await {
                            eprintln!(
                                "[codemux::browser] sweep: failed to close orphaned \
                                 session {name}: {error}"
                            );
                        }
                    }
                }
            });

            let fetch_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                use futures_util::stream::StreamExt as _;
                const TICK_SECS: u64 = 60;
                const PER_FETCH_TIMEOUT_SECS: u64 = 10;
                /// Two `git fetch` children at a time. Unbounded fan-out let
                /// a large profile start N network+disk children on one
                /// instant; the tick now drains its own queue and the next
                /// tick can't overlap it.
                const FETCH_CONCURRENCY: usize = 2;
                tokio::time::sleep(jobs::startup_jitter(std::time::Duration::from_secs(5))).await;
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(TICK_SECS)).await;

                    let window_active = fetch_handle
                        .get_webview_window("main")
                        .map(|w| {
                            let visible = w.is_visible().unwrap_or(false);
                            let minimized = w.is_minimized().unwrap_or(true);
                            visible && !minimized
                        })
                        .unwrap_or(false);
                    if !window_active {
                        continue;
                    }

                    let state: tauri::State<'_, state::AppStateStore> = fetch_handle.state();
                    let entries = state.fetchable_workspace_checkouts();
                    let targets = jobs::dedupe_fetch_targets(&entries);
                    let tick_started = std::time::Instant::now();
                    let target_count = targets.len();

                    futures_util::stream::iter(targets)
                        .for_each_concurrent(FETCH_CONCURRENCY, |cwd| async move {
                            let mut fetch = crate::git::git_command_tokio();
                            fetch
                                .args(jobs::BACKGROUND_FETCH_ARGS)
                                .current_dir(&cwd)
                                .env("GIT_TERMINAL_PROMPT", "0")
                                .stdin(std::process::Stdio::null())
                                .stdout(std::process::Stdio::null())
                                .stderr(std::process::Stdio::null())
                                // A dropped future must take the child with
                                // it, or an unreachable network leaves a
                                // `git fetch` per repo per tick running.
                                .kill_on_drop(true);
                            if let Ok(mut child) = fetch.spawn() {
                                jobs::wait_or_stop(
                                    &mut child,
                                    std::time::Duration::from_secs(PER_FETCH_TIMEOUT_SECS),
                                    std::time::Duration::from_secs(1),
                                )
                                .await;
                            }
                        })
                        .await;

                    let tick_elapsed = tick_started.elapsed();
                    diagnostics::record_perf_timing("background.git-fetch", tick_elapsed);
                    let tick_secs = tick_elapsed.as_secs();
                    if tick_secs >= TICK_SECS {
                        eprintln!(
                            "[codemux::perf::job] git-fetch tick={tick_secs}s repos={target_count} \
                             (drain outlasted the {TICK_SECS}s period)"
                        );
                    }
                }
            });

            let pr_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                const TICK_SECS: u64 = 300;
                let mut last_poll: Option<std::time::Instant> = None;
                let mut last_status_authed: std::collections::HashMap<String, bool> =
                    std::collections::HashMap::new();
                tokio::time::sleep(jobs::startup_jitter(std::time::Duration::from_secs(3))).await;

                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                    let window_active = pr_handle.get_webview_window("main")
                        .map(|window| window.is_visible().unwrap_or(false)
                            && !window.is_minimized().unwrap_or(true))
                        .unwrap_or(false);
                    let remote_viewers = pr_handle.try_state::<web_remote::WebRemoteState>()
                        .map(|state| state.active_connection_count() > 0).unwrap_or(false);
                    if !window_active && !remote_viewers { continue; }
                    if last_poll.is_some_and(|last| last.elapsed() < std::time::Duration::from_secs(TICK_SECS)) {
                        continue;
                    }
                    let tick_started = std::time::Instant::now();
                    let mut auth_this_tick: std::collections::HashMap<String, bool> =
                        std::collections::HashMap::new();

                    let state: tauri::State<'_, state::AppStateStore> = pr_handle.state();
                    let workspaces = state.workspace_pr_poll_lookups();

                    let mut changed = false;
                    let mut refreshed = 0usize;
                    let mut skipped_unsupported = 0usize;
                    let mut skipped_unauthenticated = 0usize;
                    let mut github_targets = Vec::new();

                    for target in workspaces {
                        let workspace_id = target.workspace_id.clone();
                        let cwd = target.cwd.clone();
                        let path = std::path::PathBuf::from(&cwd);

                        // Classify from the local remote config, so a repo
                        // hosted somewhere Codemux can't serve costs one
                        // cached `git remote -v` instead of a network call.
                        let path_for_repo = path.clone();
                        let queued_at = std::time::Instant::now();
                        let detected = tokio::task::spawn_blocking(move || {
                            diagnostics::record_perf_timing(
                                "background.pr-poll.queue-delay",
                                queued_at.elapsed(),
                            );
                            git_provider::try_detect_provider(&path_for_repo)
                        })
                        .await;
                        let detected = match detected {
                            Ok(Ok(detected)) => detected,
                            Ok(Err(_)) | Err(_) => continue,
                        };
                        if !github::workspace_pr_poll_target_is_current(
                            &state.workspace_provider_poll_targets(), &workspace_id, &cwd,
                        ) { continue; }
                        changed |= state.update_workspace_provider_kind(
                            &workspace_id,
                            git_provider::provider_kind_field(&detected),
                        );
                        let provider = git_provider::provider_for_detection(&detected);
                        if !provider.is_implemented() {
                            skipped_unsupported += 1;
                            continue;
                        }

                        let auth_key = format!(
                            "{}|{}",
                            detected.kind.as_str(),
                            detected.host.as_deref().unwrap_or(""),
                        );
                        let authed = match auth_this_tick.get(&auth_key) {
                            Some(authed) => *authed,
                            None => {
                                let probe = provider.clone();
                                let auth_path = path.clone();
                                let queued_at = std::time::Instant::now();
                                let status = tokio::task::spawn_blocking(move || {
                                    diagnostics::record_perf_timing(
                                        "background.pr-poll.queue-delay",
                                        queued_at.elapsed(),
                                    );
                                    if probe.kind() == git_provider::ProviderKind::GitHub {
                                        github::check_gh_status_for_path(&auth_path)
                                    } else {
                                        probe.auth_status()
                                    }
                                })
                                .await;
                                let authed = matches!(
                                    status,
                                    Ok(github::GhStatus::Authenticated { .. })
                                );
                                auth_this_tick.insert(auth_key.clone(), authed);
                                if last_status_authed.get(&auth_key) != Some(&authed) {
                                    eprintln!(
                                        "[codemux::pr-poll] {} auth status: {} (was: {:?})",
                                        auth_key,
                                        if authed { "authenticated" } else { "unavailable" },
                                        last_status_authed.get(&auth_key),
                                    );
                                    last_status_authed.insert(auth_key, authed);
                                }
                                authed
                            }
                        };
                        if !authed {
                            skipped_unauthenticated += 1;
                            continue;
                        }

                        if provider.kind() == git_provider::ProviderKind::GitHub {
                            github_targets.push(target);
                            continue;
                        }

                        let path_for_pr = path.clone();
                        let provider_for_pr = provider.clone();
                        let queued_at = std::time::Instant::now();
                        let pr_result = tokio::task::spawn_blocking(move || {
                            diagnostics::record_perf_timing(
                                "background.pr-poll.queue-delay",
                                queued_at.elapsed(),
                            );
                            provider_for_pr.workspace_pull_requests(&path_for_pr)
                        })
                        .await;

                        if !github::workspace_pr_poll_target_is_current(
                            &state.workspace_provider_poll_targets(), &workspace_id, &cwd,
                        ) { continue; }
                        match pr_result {
                            Ok(lookup) => {
                                if let Err(e) = &lookup {
                                    eprintln!(
                                        "[codemux::pr-poll] workspace PR lookup failed for {workspace_id}: {e}"
                                    );
                                }
                                let outcome = github::workspace_prs_outcome(lookup);
                                if !matches!(outcome, github::WorkspacePrsOutcome::Preserve) {
                                    refreshed += 1;
                                }
                                changed |= state.publish_workspace_pr_lookup(&target, outcome);
                            }
                            Err(e) => {
                                eprintln!(
                                    "[codemux::pr-poll] join error for {workspace_id}: {e}"
                                );
                            }
                        }
                    }

                    if !github_targets.is_empty() {
                        let paths = github_targets
                            .iter()
                            .map(|target| std::path::PathBuf::from(&target.cwd))
                            .collect::<Vec<_>>();
                        let queued_at = std::time::Instant::now();
                        let batch = tokio::task::spawn_blocking(move || {
                            diagnostics::record_perf_timing("background.pr-poll.queue-delay", queued_at.elapsed());
                            github::get_workspace_prs_batch(&paths)
                        })
                        .await;
                        match batch {
                            Ok(results) if results.len() == github_targets.len() => {
                                let (batch_changed, batch_refreshed) = publish_workspace_pr_batch(&state, &github_targets, results);
                                changed |= batch_changed;
                                refreshed += batch_refreshed;
                            }
                            Ok(_) => {
                                eprintln!("[codemux::pr-poll] invalid GitHub batch result count; preserving PRs")
                            }
                            Err(error) => eprintln!("[codemux::pr-poll] GitHub batch join error: {error}"),
                        }
                    }

                    if changed {
                        state::schedule_emit_app_state(&pr_handle);
                    }
                    if refreshed > 0 {
                        eprintln!(
                            "[codemux::pr-poll] tick — refreshed={refreshed} \
                             skipped_unsupported={skipped_unsupported} \
                             skipped_unauthenticated={skipped_unauthenticated}"
                        );
                    }
                    last_poll = Some(std::time::Instant::now());
                    let tick_elapsed = tick_started.elapsed();
                    diagnostics::record_perf_timing("background.pr-poll", tick_elapsed);
                    let tick_ms = tick_elapsed.as_millis();
                    if tick_ms > 50 {
                        eprintln!("[codemux::perf::job] pr-poll tick={tick_ms}ms");
                    }
                }
            });

            let port_handle = app.handle().clone();
            let port_singleflight = std::sync::Arc::new(jobs::SingleflightJob::default());
            let port_scan_cache =
                std::sync::Arc::new(std::sync::Mutex::new(ports::PortScanCache::default()));
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(jobs::startup_jitter(std::time::Duration::from_millis(1500)))
                    .await;
                loop {
                    tokio::time::sleep(std::time::Duration::from_secs(3)).await;

                    let window_active = port_handle
                        .get_webview_window("main")
                        .map(|w| {
                            let visible = w.is_visible().unwrap_or(false);
                            let minimized = w.is_minimized().unwrap_or(true);
                            visible && !minimized
                        })
                        .unwrap_or(false);
                    let remote_viewers = port_handle
                        .try_state::<web_remote::WebRemoteState>()
                        .map(|s| s.active_connection_count() > 0)
                        .unwrap_or(false);
                    if !jobs::should_poll_ports(window_active, remote_viewers) {
                        continue;
                    }

                    let app_state: tauri::State<'_, state::AppStateStore> = port_handle.state();
                    let pty_state: tauri::State<'_, terminal::PtyState> = port_handle.state();

                    let session_pids = pty_state.get_session_pids();
                    let session_workspaces = app_state.all_session_workspaces();
                    let workspace_cwds = app_state.all_workspace_cwds();
                    let workspace_paths = app_state.all_workspace_paths();
                    let Some(generation) = port_singleflight.request() else {
                        diagnostics::record_perf_timing(
                            "background.port-scan.overlap",
                            std::time::Duration::ZERO,
                        );
                        continue;
                    };

                    let job = port_singleflight.clone();
                    let cache = port_scan_cache.clone();
                    let result_handle = port_handle.clone();
                    tauri::async_runtime::spawn(async move {
                        let scan_started = std::time::Instant::now();
                        let queued_at = std::time::Instant::now();
                        let scan = tokio::task::spawn_blocking(move || {
                            diagnostics::record_perf_timing(
                                "background.port-scan.queue-delay",
                                queued_at.elapsed(),
                            );
                            let mut cache = cache.lock().unwrap_or_else(|e| e.into_inner());
                            ports::scan_ports_with_cache(
                                &mut cache,
                                &session_pids,
                                &session_workspaces,
                                &workspace_cwds,
                                &workspace_paths,
                            )
                        })
                        .await;
                        let elapsed = scan_started.elapsed();
                        diagnostics::record_perf_timing("background.port-scan", elapsed);

                        let completed = job.complete(generation, || {
                            let Ok(ports) = scan else {
                                eprintln!("[codemux::job] port scan worker panicked");
                                return;
                            };
                            let port_snapshots: Vec<state::PortInfoSnapshot> = ports
                                .into_iter()
                                .map(|p| state::PortInfoSnapshot {
                                    port: p.port,
                                    pid: p.pid,
                                    process_name: p.process_name,
                                    workspace_id: p.workspace_id,
                                    label: p.label,
                                    source: p.source,
                                })
                                .collect();
                            let state: tauri::State<'_, state::AppStateStore> =
                                result_handle.state();
                            if let Some(delta) =
                                state.update_detected_ports_delta(port_snapshots)
                            {
                                state::emit_app_state_delta(&result_handle, delta);
                            }
                            if elapsed.as_millis() > 50 {
                                eprintln!(
                                    "[codemux::perf::job] port-poll tick={}ms",
                                    elapsed.as_millis()
                                );
                            }
                        });
                        if !completed {
                            diagnostics::record_perf_timing(
                                "background.port-scan.stale-result",
                                std::time::Duration::ZERO,
                            );
                        }
                    });
                }
            });

            let revision_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                loop {
                    tokio::time::sleep(
                        std::time::Duration::from_secs(60)
                            + jobs::startup_jitter(std::time::Duration::from_secs(10)),
                    )
                    .await;
                    state::emit_app_state_revision(&revision_handle);
                }
            });

            // Workspaces sync loop — mirror the local workspace list
            // into the `workspaces_sync` SQLite table, then push/pull
            // against /api/workspaces. Runs every 30 seconds so cross-
            // device visibility is eventually consistent within that
            // window without each individual workspace mutation having
            // to call out to the sync layer. The reconcile step
            // (snapshot → workspaces_sync) is cheap (a diff over a
            // small list); the push/pull only fires when there are
            // dirty rows OR the server has new rows to advertise.
            //
            // Failure mode: any reconcile or sync error is logged and
            // the loop continues. The dirty flag stays set so the
            // next tick re-tries.
            let sync_handle = app.handle().clone();
            tauri::async_runtime::spawn(async move {
                tokio::time::sleep(std::time::Duration::from_secs(5)).await;
                loop {
                    let app_state: tauri::State<'_, state::AppStateStore> =
                        sync_handle.state();
                    let db: tauri::State<'_, database::DatabaseStore> =
                        sync_handle.state();
                    if let Err(error) = workspaces_sync::reconcile_from_state(
                        db.inner(),
                        app_state.inner(),
                    ) {
                        eprintln!(
                            "[codemux::workspaces-sync] reconcile failed: {error}"
                        );
                    }
                    if let Err(error) =
                        workspaces_sync::try_sync_with_app(&sync_handle).await
                    {
                        eprintln!(
                            "[codemux::workspaces-sync] background sync failed: {error}"
                        );
                    }
                    tokio::time::sleep(std::time::Duration::from_secs(30)).await;
                }
            });

            #[cfg(debug_assertions)]
            if mode == AppMode::Gui {
                let pid = std::process::id();
                let startup_id =
                    std::env::var("CODEMUX_STARTUP_ID").unwrap_or_else(|_| "<unset>".into());
                if let Some(window) = app.get_webview_window("main") {
                    crate::diagnostics::native_startup_breadcrumb(&format!(
                        "[{}] startup_id={} pid={} component=tauri event=main_window_available",
                        chrono::Local::now().format("%s"),
                        startup_id,
                        pid
                    ));
                    window.on_window_event(move |event: &tauri::WindowEvent| {
                        crate::diagnostics::native_startup_breadcrumb(&format!(
                            "[{}] startup_id={} pid={} component=window label=main event={:?}",
                            chrono::Local::now().format("%s"),
                            startup_id,
                            pid,
                            event
                        ));
                    });
                } else {
                    crate::diagnostics::native_startup_breadcrumb(&format!(
                        "[{}] startup_id={} pid={} component=tauri event=main_window_missing",
                        chrono::Local::now().format("%s"),
                        startup_id,
                        pid
                    ));
                }
            }

            #[cfg(debug_assertions)]
            crate::auth::seed_dev_offline_login(&app.state::<crate::database::DatabaseStore>());

            crate::web_remote::restore_on_boot(app.handle());
            crate::mcp_connector::restore_on_boot(app.handle());

            #[cfg(debug_assertions)]
            crate::web_remote::e2e_autostart(app.handle());

            #[cfg(debug_assertions)]
            {
                let pid = std::process::id();
                let startup_id =
                    std::env::var("CODEMUX_STARTUP_ID").unwrap_or_else(|_| "<unset>".into());
                crate::diagnostics::native_startup_breadcrumb(&format!(
                    "[{}] startup_id={} pid={} component=tauri event=setup_exit",
                    chrono::Local::now().format("%s"),
                    startup_id,
                    pid
                ));
            }

            diagnostics::record_startup_milestone("startup.setup-exit");

            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_chatgpt_status,
            commands::start_chatgpt_login,
            commands::cancel_chatgpt_login,
            commands::disconnect_chatgpt,
            commands::acknowledge_chatgpt_welcome,
            commands::get_local_workbench,
            commands::set_local_workbench,
            commands::workflows::workflow_capabilities,
            commands::workflows::workflow_list,
            commands::workflows::workflow_get,
            commands::workflows::workflow_create,
            commands::workflows::workflow_script_execute,
            commands::workflows::workflow_pause,
            commands::workflows::workflow_resume,
            commands::workflows::workflow_cancel,
            commands::workflows::workflow_cancel_task,
            commands::workflows::workflow_retry,
            commands::workflows::workflow_reconcile,
            commands::workflows::workflow_replace,
            commands::workflows::workflow_retire,
            commands::workflows::workflow_message,
            commands::workflows::workflow_script_save,
            commands::workflows::workflow_script_list,
            commands::workflows::workflow_integrate_artifact,
            commands::workflows::workflow_artifact_preview,
            plugins::commands::plugins_root,
            plugins::platform_transport::plugins_platform_request,
            plugins::commands::plugins_list,
            plugins::commands::plugins_read_source,
            plugins::commands::plugins_watch,
            plugins::commands::plugins_reveal_root,
            plugins::commands::plugins_get_decisions,
            plugins::commands::plugins_set_enabled,
            plugins::commands::plugins_safe_mode_status,
            plugins::commands::plugins_startup_checkpoint,
            plugins::commands::plugins_resume,
            plugins::commands::plugins_set_event_tap,
            plugins::host::plugins_host_acquire,
            plugins::host::plugins_host_release,
            plugins::host::plugins_process_run,
            plugins::host::plugins_process_which,
            plugins::host::plugins_os_info,
            plugins::host::plugins_fs,
            plugins::host::plugins_tool_status,
            plugins::host::plugins_tool_install,
            plugins::mcp::plugins_mcp_register,
            plugins::mcp::plugins_mcp_unregister,
            plugins::mcp::plugins_mcp_list_tools,
            plugins::mcp::plugins_mcp_call_tool,
            plugins::mcp::plugins_mcp_status,
            plugins::commands::plugins_chat_status,
            plugins::commands::plugins_chat_request_compaction,
            plugins::commands::plugins_catalog,
            plugins::commands::plugins_preview_install,
            plugins::commands::plugins_install,
            plugins::commands::plugins_remove,
            diagnostics::get_performance_diagnostics,
            commands::get_current_theme,
            commands::get_omarchy_theme,
            commands::get_app_state,
            commands::create_workspace,
            commands::create_empty_workspace,
            commands::materialize_chat_workspace,
            commands::get_or_create_home_workspace,
            // MCP runtime registry commands. Frontend invokes these via
            // `src/tauri/commands.ts` and `src/hooks/use-mcp-runtime.ts`.
            // Defined in `commands/mcp.rs`; missing registration is what
            // produced the "Command get_mcp_runtime_status not found"
            // warnings.
            commands::list_mcp_servers,
            commands::get_mcp_runtime_status,
            commands::set_mcp_disabled_ids,
            commands::prime_mcp_runtime,
            commands::start_mcp_server_cmd,
            commands::stop_mcp_server_cmd,
            commands::restart_mcp_server_cmd,
            commands::approve_mcp_server,
            commands::list_mcp_tools_for_server,
            commands::activate_workspace,
            commands::touch_workspace,
            commands::rename_workspace,
            commands::set_workspace_muted,
            commands::set_workspace_pinned,
            commands::close_workspace,
            commands::detect_editors,
            commands::open_in_editor,
            commands::create_worktree_workspace,
            commands::import_worktree_workspace,
            commands::close_workspace_with_worktree,
            commands::workspaces_worktree_sizes,
            commands::archive_workspace,
            commands::archive_workspace_without_teardown,
            commands::unarchive_workspace,
            commands::delete_archived_workspace,
            commands::generate_branch_name,
            commands::generate_random_branch_name,
            commands::generate_workspace_title,
            commands::split_pane,
            commands::activate_pane,
            commands::cycle_pane,
            commands::close_pane,
            commands::swap_panes,
            commands::resize_split,
            commands::set_ai_commit_message_enabled,
            commands::set_ai_commit_message_cli,
            commands::set_ai_commit_message_model,
            commands::create_tab,
            commands::close_tab,
            commands::activate_tab,
            commands::rename_tab,
            commands::reorder_tabs,
            commands::git_pull_changes,
            commands::git_fetch_changes,
            commands::git_fetch_prune,
            commands::git_stash_push,
            commands::git_stash_pop,
            commands::git_amend_commit,
            commands::git_undo_last_commit,
            commands::git_discard_file,
            commands::git_commits_ahead,
            commands::refresh_workspace_git_info,
            commands::checkout_default_branch_in_workspace,
            commands::create_browser_pane,
            commands::dock_browser_in_right_panel,
            commands::undock_browser_from_right_panel,
            commands::agent_browser_run,
            commands::agent_browser_pending_confirmation,
            commands::agent_browser_respond_confirmation,
            commands::start_browser_stream,
            commands::ensure_browser_preset_navigation,
            commands::browser_preset_navigation_status,
            commands::browser_stream_bridge_endpoints,
            commands::get_browser_data_size,
            commands::clear_browser_cookies,
            commands::clear_all_browser_data,
            commands::list_project_files,
            commands::read_file_for_attachment,
            commands::list_project_folders,
            commands::read_folder_for_attachment,
            commands::get_feature_flags,
            commands::set_agent_chat_enabled,
            commands::quit_app,
            commands::get_home_dir,
            local_session_import::agent_chat_scan_local_sessions,
            local_session_import::agent_chat_import_local_sessions,
            commands::agent_chat_create_pane,
            commands::agent_chat_close_pane,
            commands::dev_agent_chat_spawn_test_pane,
            commands::agent_chat_start_session,
            mcp_connector::agent_connector_status,
            mcp_connector::agent_connector_set_config,
            mcp_connector::agent_connector_approve,
            mcp_connector::agent_connector_deny,
            mcp_connector::agent_connector_revoke,
            mcp_connector::agent_connector_issue,
            mcp_connector::agent_connector_revoke_all,
            commands::agent_chat_send_turn,
            commands::agent_chat_stage_image,
            commands::agent_chat_discard_staged_image,
            commands::agent_chat_read_image,
            commands::agent_chat_read_local_image,
            commands::agent_chat_prime_mcp,
            commands::agent_chat_cancel_queued_turn,
            commands::agent_chat_send_queued_turn_now,
            commands::agent_chat_interrupt_turn,
            commands::agent_chat_stop_monitoring,
            commands::agent_chat_turn_active,
            commands::side_chat::agent_chat_side_chat_list,
            commands::side_chat::agent_chat_side_chat_start,
            commands::side_chat::agent_chat_side_chat_send,
            commands::side_chat::agent_chat_side_chat_close,
            commands::usage_resume::agent_chat_resume_after_usage_limit,
            commands::usage_resume::agent_chat_cancel_usage_resume,
            commands::agent_chat_respond_to_request,
            commands::async_questions::agent_chat_answer_question,
            commands::async_questions::agent_chat_question_attention,
            commands::agent_chat_set_model,
            commands::delegation::delegation_local_context,
            delegation::commands::delegation_host_info,
            delegation::commands::delegation_grants,
            delegation::commands::delegation_authorize,
            delegation::commands::delegation_revoke,
            delegation::commands::delegate_task,
            delegation::commands::delegation_list,
            delegation::commands::delegation_read,
            delegation::commands::delegation_cancel,
            delegation::commands::delegation_respond,
            delegation::commands::delegation_deliver,
            commands::agent_chat_set_service_tier,
            commands::agent_chat_set_permission_mode,
            commands::list_chat_provider_capabilities,
            commands::hermes::hermes_profiles,
            commands::hermes::hermes_binding,
            commands::hermes::hermes_catalog,
            commands::hermes::hermes_disconnect,
            commands::custom_acp::acp_agents,
            commands::custom_acp::acp_save_agent,
            commands::custom_acp::acp_delete_agent,
            commands::custom_acp::acp_probe,
            commands::custom_acp::acp_binding,
            commands::custom_acp::acp_catalog,
            commands::custom_acp::acp_thread_catalog,
            commands::custom_acp::acp_set_config,
            commands::agent_chat_provider_health,
            commands::provider_updates::agent_chat_provider_update_check,
            commands::provider_updates::agent_chat_provider_update,
            commands::provider_updates::provider_updates_local,
            commands::provider_updates::provider_update_local,
            commands::provider_updates::provider_updates_device,
            commands::provider_updates::provider_update_device,
            commands::provider_updates::device_helper_update,
            commands::list_chat_slash_commands,
            commands::agent_chat_hooks,
            commands::list_launch_gemini_models,
            commands::agent_chat_stop_session,
            commands::agent_chat_list_sessions,
            commands::agent_chat_list_session_mentions,
            commands::agent_chat_get_session_context,
            commands::agent_chat_search,
            commands::agent_chat_open_search_result,
            commands::follow_ups::follow_up_providers,
            commands::follow_ups::follow_up_list,
            commands::follow_ups::follow_up_start,
            commands::follow_ups::follow_up_merge_all,
            commands::agent_chat_get_session,
            commands::agent_chat_update_session_config,
            commands::agent_chat_delete_session,
            commands::agent_chat_list_messages,
            commands::agent_chat_list_messages_after,
            commands::agent_chat_list_messages_tail,
            commands::agent_chat_list_messages_before,
            commands::agent_chat_thread_head_id,
            commands::agent_chat_get_tool_result,
            commands::agent_chat_get_tool_result_image,
            commands::agent_chat_list_turn_checkpoints,
            commands::agent_chat_revert_turn_checkpoint,
            commands::agent_chat_undo_turn_revert,
            commands::attach_agent_chat_output,
            commands::detach_agent_chat_output,
            commands::usage_summary,
            commands::usage_export_csv,
            commands::usage_scan_provider_history,
            commands::usage_refresh_quota,
            commands::usage_price_overrides,
            commands::usage_set_price_override,
            commands::list_tool_permissions,
            commands::remove_tool_permission,
            commands::list_skills,
            commands::start_skills_watcher,
            commands::pick_folder_dialog,
            commands::pick_files_dialog,
            commands::pick_save_file_dialog,
            commands::pick_open_file_dialog,
            terminal::create_terminal_session,
            terminal::activate_terminal_session,
            terminal::close_terminal_session,
            terminal::restart_terminal_session,
            terminal::get_terminal_status,
            terminal::attach_pty_output,
            terminal::detach_pty_output,
            terminal::pause_pty_output,
            terminal::resume_pty_output,
            terminal::terminal_session_cwds,
            terminal::terminal_foreground_jobs,
            terminal::write_to_pty,
            terminal::resize_pty,
            terminal::clear_agent_status,
            commands::db_set_setting,
            commands::db_delete_setting,
            commands::db_get_all_settings,
            commands::db_get_ui_state,
            commands::db_set_ui_state,
            commands::db_add_recent_project,
            commands::db_get_recent_projects,
            commands::get_project_scripts,
            commands::get_project_scripts_for_review,
            commands::discard_project_scripts_review,
            commands::set_project_scripts,
            commands::set_project_run_script,
            commands::check_is_git_repo,
            commands::init_git_repo_no_commit,
            commands::create_empty_repo,
            commands::get_git_status,
            commands::get_git_diff,
            commands::get_base_branch_diff,
            commands::get_base_branch_file_diff,
            commands::get_default_branch,
            commands::git_stage_files,
            commands::git_unstage_files,
            commands::git_commit_changes,
            commands::git_push_changes,
            commands::get_git_branch_info,
            commands::list_branches,
            commands::list_branches_detailed,
            commands::remove_worktree,
            commands::list_worktrees,
            commands::get_merge_state,
            commands::abort_merge,
            commands::continue_merge,
            commands::git_clone_repo,
            commands::check_claude_available,
            commands::generate_ai_commit_message,
            commands::generate_ai_pr_description,
            commands::check_github_repo,
            commands::discover_source_control,
            commands::check_provider_auth,
            commands::get_branch_pull_request,
            commands::create_pull_request,
            commands::list_pull_requests,
            commands::get_github_pr_by_path,
            commands::get_github_pr_diff_by_path,
            commands::get_pr_review_diff,
            commands::add_pr_inline_comment,
            commands::submit_pr_review_with_comments,
            commands::list_incoming_prs,
            commands::list_prs_overview,
            commands::refresh_github_read_cache,
            commands::list_prs_overview_stats,
            commands::github_rate_limit,
            commands::merge_pull_request,
            commands::close_pull_request,
            commands::reopen_pull_request,
            commands::set_pr_ready,
            commands::update_pull_request,
            commands::request_pr_review,
            commands::get_check_log_excerpt,
            commands::get_pull_request_checks,
            commands::get_pr_review_comments,
            commands::get_pr_inline_comments,
            commands::get_pr_review_threads,
            commands::reply_to_pr_thread,
            commands::set_pr_thread_resolved,
            commands::submit_pr_review,
            commands::get_pr_timeline,
            commands::list_github_issues,
            commands::list_github_issues_by_path,
            commands::get_github_issue_by_path,
            commands::get_github_issue,
            commands::link_workspace_issue,
            commands::refresh_workspace_pr,
            commands::suggest_issue_branch_name,
            commands::detect_package_manager,
            commands::detect_run_candidates,
            commands::kill_port,
            commands::get_presets,
            commands::get_preset_availability,
            commands::create_preset,
            commands::update_preset,
            commands::delete_preset,
            commands::set_preset_pinned,
            commands::set_preset_bar_visible,
            commands::reorder_presets,
            commands::apply_preset,
            commands::open_provider_login_terminal,
            commands::open_provider_install_terminal,
            commands::get_workspace_config,
            commands::has_codemuxinclude,
            commands::run_workspace_setup,
            commands::run_project_dev_command,
            commands::list_directory,
            commands::search_in_files,
            commands::search_file_names,
            commands::file_exists,
            commands::file_signature,
            commands::read_file,
            commands::write_file,
            commands::paste_clipboard_image_to_file,
            commands::paste_clipboard_image,
            commands::grep_count_pattern,
            commands::start_oauth_flow,
            commands::signin_email,
            commands::signup_email,
            commands::forgot_password,
            commands::resend_verification_email,
            commands::bootstrap_session,
            commands::refresh_session,
            commands::sign_out,
            commands::get_sync_status,
            commands::skills_sync_now,
            commands::skills_sync_status,
            commands::get_export_recommended_filename,
            commands::export_skills_to_file,
            commands::import_skills_from_file,
            commands::get_synced_settings,
            commands::update_synced_settings,
            commands::update_setting,
            commands::reset_synced_settings,
            commands::hosts_list,
            commands::hosts_add,
            commands::hosts_update,
            commands::hosts_delete,
            commands::hosts_status_list,
            commands::hosts_test_connection,
            commands::hosts_bootstrap_install,
            commands::hosts_reinstall_remote,
            commands::get_local_device_name,
            commands::hosts_ssh_config_hosts,
            commands::remote_workspace::create_workspace_on_host,
            commands::workspace_push_to_host,
            commands::workspace_pull_back,
            commands::automations_list,
            commands::automations_get,
            commands::automations_create,
            commands::automations_update,
            commands::automations_set_enabled,
            commands::automations_delete,
            commands::automations_runs,
            commands::automations_check_repo_access,
            commands::workspaces_sync_list,
            commands::workspaces_sync_now,
            commands::workspaces_adoption_preview,
            commands::workspaces_adopt_synced,
            commands::workspaces_adopt_via_clone,
            commands::workspaces_adopt_project,
            commands::workspaces_reconcile_copy,
            commands::workspace_open_on_host,
            commands::get_package_format,
            resource_metrics::get_resource_metrics,
            scrollback::save_terminal_scrollback,
            scrollback::get_terminal_scrollback,
            scrollback::cache_terminal_scrollback,
            scrollback::uncache_terminal_scrollback,
            scrollback::flush_scrollback_cache,
            web_remote::web_remote_status,
            web_remote::web_remote_e2e_local_mode,
            web_remote::web_remote_enable,
            web_remote::web_remote_disable,
            web_remote::web_remote_set_config,
            web_remote::web_remote_create_pairing,
            web_remote::web_remote_list_endpoints,
            web_remote::web_remote_list_sessions,
            web_remote::web_remote_revoke_session,
            web_remote::web_remote_approve_session,
            web_remote::web_remote_reject_session,
            web_remote::web_remote_list_blocked_relay_browsers,
            web_remote::web_remote_restore_relay_browser,
            web_remote::web_remote_publish_update_available,
            web_remote::web_remote_request_update,
            web_remote::web_remote_iroh_node_id,
            web_remote::web_remote_registration_status,
            environments::environment_info,
            environments::environment_account_request,
            environments::environment_dial,
            environments::environment_stream_write,
            environments::environment_stream_close,
            web_remote::web_remote_retry,
            webview_tuning::get_renderer_mode,
            webview_tuning::get_precise_wheel_available,
            webview_recovery::reload_interface,
            // Native window background, so a light palette doesn't launch
            // behind `tauri.conf.json`'s near-black default.
            set_window_background,
            vscode_marketplace::vscode_marketplace_search,
            vscode_marketplace::vscode_marketplace_fetch_themes,
            commands::pr_watch::pr_watch_start,
            commands::pr_watch::pr_watch_stop,
            commands::pr_watch::pr_watch_status,
            commands::secret_requests::agent_secret_requests,
            commands::secret_requests::agent_secret_request_answer,
            commands::automations_webhook_credentials,
            commands::automations_rotate_webhook_token,
            commands::automations_set_webhook_signature,
            commands::secrets_store,
            commands::secrets_delete,
            commands::turn_diff::agent_chat_get_turn_diff,
            commands::chat_fork::agent_chat_fork_check,
            commands::chat_fork::agent_chat_fork_thread,
            commands::chat_fork::agent_chat_fork_origin,
            worktree_cleanup::worktree_cleanup_scan,
            worktree_cleanup::worktree_cleanup_remove,
            worktree_cleanup::worktree_cleanup_set_auto,
            commands::provider_accounts_list,
            commands::provider_accounts_refresh,
            commands::provider_account_add,
            commands::provider_account_rename,
            commands::provider_account_remove,
            commands::provider_account_set_default,
            commands::provider_account_open_sign_in,
            commands::provider_account_thread,
            commands::provider_account_switch_thread,
            web_remote::native_push::web_remote_push_devices,
            commands::agent_chat::agent_chat_delivery_attention,
            commands::agent_chat::agent_chat_acknowledge_delivery,
            commands::agent_chat::agent_chat_retry_delivery,
            commands::queued_turns::agent_chat_list_queued_turns,
            commands::queued_turns::agent_chat_edit_queued_turn,
            commands::queued_turns::agent_chat_move_queued_turn,
            commands::queued_turns::agent_chat_cancel_saved_queued_turn,
            commands::queued_turns::agent_chat_send_saved_queued_turn,
            commands::provider_switch::agent_chat_switch_provider,
            commands::context_handoff::agent_chat_start_fresh_with_summary,
        ])
}

pub fn build_headless_app() -> tauri::Result<tauri::App<tauri::test::MockRuntime>> {
    let layout = state::load_persisted_state_checked().map_err(std::io::Error::other)?;
    let mut app = build_core_app(
        tauri::Builder::<tauri::test::MockRuntime>::new(),
        AppMode::ServeHeadless,
        layout,
    )
    .build(app_context())?;

    #[allow(deprecated)]
    app.run_iteration(|_app, _event| {});

    // Tauri's own `setup` creates every window declared in `tauri.conf.json`
    // (that is where "main" comes from now). Keep a fallback so a config that
    // stops declaring it — or declares it with `create: false` — can't silently
    // leave the WS dispatcher without a webview to drive.
    if app.get_webview_window("main").is_none() {
        tauri::WebviewWindowBuilder::new(&app, "main", tauri::WebviewUrl::default()).build()?;
    }

    Ok(app)
}
