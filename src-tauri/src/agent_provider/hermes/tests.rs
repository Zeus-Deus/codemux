use super::*;
use std::path::Path;
impl BindingStore for crate::database::DatabaseStore {
    fn load(&self, thread: &str) -> Result<Option<Binding>, String> {
        self.hermes_binding(thread)
    }
    fn save(&self, binding: &Binding) -> Result<(), String> {
        self.save_hermes_binding(binding)
    }
}
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn review_l3_native_stop_wakes_cold_hermes_profile_operation_wait() {
    use crate::commands::agent_chat::{self, ProviderRegistry};
    use tauri::Manager;
    let binary = std::env::var_os("CODEMUX_NATIVE_CURSOR_FIXTURE").map(std::path::PathBuf::from)
        .unwrap_or_else(|| crate::test_isolation::fixture_bin(format!("fake_cursor_acp{}", std::env::consts::EXE_SUFFIX)));
    assert!(binary.is_file(), "synthetic ACP fixture required, never a real Hermes CLI");
    let placeholder = Arc::new(crate::agent_provider::cursor::CursorAgentProvider::new(
        crate::agent_provider::cursor::CursorProviderConfig {binary:binary.clone(), event_channel_capacity:128, mcp_registry: None },
    ));
    let (app, root, workspace, pane) = crate::agent_control::guard_tests::fixture(placeholder, "cold-hermes-b").await;
    let provider = Arc::new(HermesProvider::new(Arc::new(binding::AppBindingStore(app.handle().clone()))));
    app.state::<ProviderRegistry>().set_hermes(provider.clone()).await;
    app.state::<crate::state::AppStateStore>().claim_agent_chat_pane_checked(&pane,
        ProviderKind::Hermes,"cold-hermes-b",Some("cold-hermes-b"), |_| Ok(())).unwrap();
    let db = app.state::<crate::database::DatabaseStore>();
    db.upsert_agent_chat_session("cold-hermes-b",&workspace,Some(root.path().to_str().unwrap()),"hermes").unwrap();
    db.update_agent_chat_session_config("cold-hermes-b", &crate::database::AgentChatSessionConfig {
        permission_mode:Some(None),..Default::default()
    }).unwrap();
    std::fs::write(root.path().join("config.yaml"),"model: {provider: custom}\n").unwrap();
    let profile = profile::resolve(&binary, root.path(), "default").unwrap();
    let mut b = test_binding(root.path()); b.profile=profile.clone(); b.thread_id="cold-hermes-b".into();
    b.workspace_id=Some(workspace); b.current_native_id=b.acp_session_id.clone(); b.cleanup_pending=false;
    db.save_hermes_binding(&b).unwrap();
    let child = JsonRpcChild::spawn(SpawnConfig {program:binary,args:vec![],env:HashMap::new(),cwd:Some(root.path().into()),default_timeout:Duration::from_secs(2)}).await.unwrap();
    let (barrier, _rx) = mpsc::unbounded_channel();
    let runtime = Arc::new(Runtime {
        fixture_start_wait:Notify::new(),child,ownership:std::sync::Mutex::new(None),installation_stamp:installation_stamp(&profile).unwrap(),profile:profile.clone(),
        operation:Mutex::new(()),routes:Mutex::new(HashMap::new()),commands:Mutex::new(HashMap::new()),queue:Mutex::new(Queue::default()),barrier,
        credentials:test_credentials(None),
    });
    provider.inner.runtimes.lock().await.insert(runtime_key(&profile),runtime.clone());
    // Same actual runtime.operation mutex that A's foreground approval owns.
    let held_by_a = runtime.operation.lock().await;
    let handle = app.handle().clone();
    let send = tokio::spawn(async move {
        agent_chat::send_desktop_turn(handle,ProviderKind::Hermes,
            serde_json::from_value(json!({"thread_id":"cold-hermes-b","text":"Never dispatch","model_override":null})).unwrap()).await
    });
    tokio::time::timeout(Duration::from_secs(2),runtime.fixture_start_wait.notified()).await.unwrap();
    let stop = agent_chat::agent_chat_stop_session(app.handle().clone(),ProviderKind::Hermes,ThreadId("cold-hermes-b".into()));
    tokio::pin!(stop);
    let stop_before_release = tokio::time::timeout(Duration::from_millis(150),stop.as_mut()).await;
    let woke = stop_before_release.is_ok();
    if let Ok(result) = stop_before_release { result.unwrap(); }
    drop(held_by_a);
    if !woke { stop.await.unwrap(); }
    assert!(send.await.unwrap().is_err());
    runtime.child.shutdown().await.unwrap();
    assert!(woke, "Stop must release B's activity/native locks while A still owns the Hermes profile gate");
    assert!(!db.hermes_binding("cold-hermes-b").unwrap().unwrap().cleanup_pending,
        "cancelled pre-dispatch startup must not access new/load or commit a worktree execution hold");
    assert!(!provider.has_session(&ThreadId("cold-hermes-b".into())).await);
}

#[derive(Debug, Default)]
struct ReviewDispatchAuthority {
    revoked: std::sync::atomic::AtomicBool,
    prepared: std::sync::atomic::AtomicUsize,
    committed: std::sync::atomic::AtomicUsize,
    aborted: std::sync::atomic::AtomicUsize,
}
#[async_trait]
impl crate::agent_provider::types::TurnDispatchCheckpoint for ReviewDispatchAuthority {
    fn native_stop_generation(&self) -> Result<u64, crate::agent_provider::ProviderError> { Ok(0) }

    fn authorize_dispatch(&self) -> Result<(), ProviderError> {
        if self.revoked.load(std::sync::atomic::Ordering::SeqCst) {
            Err(invalid("grant_revoked: synthetic Q1 authority revoked"))
        } else { Ok(()) }
    }
    async fn prepare(&self) { self.prepared.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }
    async fn commit(&self) { self.committed.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }
    async fn abort(&self) { self.aborted.fetch_add(1, std::sync::atomic::Ordering::SeqCst); }
}

fn test_credentials(registry: Option<crate::mcp::registry::McpRegistry>) -> Credentials {
    Credentials { registry, prefix: format!("hermes:{}:", uuid::Uuid::new_v4()) }
}
async fn review_pump_fixture() -> (tempfile::TempDir, HermesProvider, Arc<Runtime>, Arc<Chat>, tokio::task::JoinHandle<()>) {
    review_pump_fixture_with_binary(None).await
}
async fn review_pump_fixture_with_binary(binary: Option<std::path::PathBuf>) -> (tempfile::TempDir, HermesProvider, Arc<Runtime>, Arc<Chat>, tokio::task::JoinHandle<()>) {
    let root = tempfile::tempdir().unwrap();
    // Launch only the compiled synthetic ACP peer, never the official Hermes CLI.
    let binary = binary.or_else(||std::env::var_os("CODEMUX_NATIVE_CURSOR_FIXTURE").map(std::path::PathBuf::from))
        .unwrap_or_else(|| crate::test_isolation::fixture_bin(format!("fake_cursor_acp{}", std::env::consts::EXE_SUFFIX)));
    assert!(binary.is_file(), "build the fake_cursor_acp test fixture first");
    std::fs::write(root.path().join("config.yaml"), "model: {provider: custom}\n").unwrap();
    let profile = profile::resolve(&binary, root.path(), "default").unwrap();
    let provider = HermesProvider::new(Arc::new(crate::database::init_test_database()));
    let env = HashMap::from([(
        "CODEMUX_AGENT_CONTROL_FIXTURE_ROOT".into(), root.path().to_string_lossy().into_owned(),
    )]);
    let child = JsonRpcChild::spawn(SpawnConfig {program:binary, args:vec![], env, cwd:Some(root.path().into()), default_timeout:Duration::from_secs(3)}).await.unwrap();
    let mut notifications = child.notifications();
    let mut requests = child.incoming_requests().unwrap();
    let (barrier, mut barriers) = mpsc::unbounded_channel::<oneshot::Sender<()>>();
    let runtime = Arc::new(Runtime {fixture_start_wait:Notify::new(), child, ownership:std::sync::Mutex::new(None),
        installation_stamp:installation_stamp(&profile).unwrap(), profile:profile.clone(), operation:Mutex::new(()),
        routes:Mutex::new(HashMap::new()), commands:Mutex::new(HashMap::new()), queue:Mutex::new(Queue::default()), barrier,
        credentials:test_credentials(None)});
    let mut binding = test_binding(root.path()); binding.profile=profile; binding.acp_session_id=Some("review-session".into());
    binding.current_native_id=Some("existing-native".into());
    let chat = Arc::new(Chat {binding:Mutex::new(binding), runtime:runtime.clone(), mcp_servers:json!([]),
        mcp: None,
        state:Mutex::new(ChatState::default()), finished:Notify::new()});
    provider.inner.chats.lock().await.insert(ThreadId("thread".into()), chat.clone());
    runtime.routes.lock().await.insert("review-session".into(), Arc::downgrade(&chat));
    let inner = provider.inner.clone(); let r = runtime.clone();
    let task = tokio::spawn(async move {
        loop {
            tokio::select! { biased;
                Some(request) = requests.recv() => inner.permission(&r, request).await,
                Ok(n) = notifications.recv() => inner.notification(&r, n).await,
                Some(done) = barriers.recv() => { let _ = done.send(()); },
                else => break,
            }
        }
    });
    (root, provider, runtime, chat, task)
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn orchestration_message_hermes_idle_and_busy_scheduler_intent() {
    use crate::agent_provider::message::InputIntent;
    let (_root, provider, runtime, chat, task) = review_pump_fixture().await;
    let mut events = provider.inner.events.subscribe();
    // Freeze dispatch without marking the scheduler busy: the first send
    // still reserves an idle slot, and the next must wait behind it.
    let held = runtime.operation.lock().await;
    let first = provider.send_turn(turn("thread", "immediate")).await.unwrap().queued_id.unwrap();
    let second = provider.send_turn(turn("thread", "waiting")).await.unwrap().queued_id.unwrap();
    let mut intents = HashMap::new();
    while let Ok(event) = events.try_recv() {
        if let ProviderRuntimeEvent::TurnQueued { queued_id, provenance, .. } = event {
            intents.insert(queued_id, provenance.input_intent);
        }
    }
    assert_eq!(intents[&first], InputIntent::TurnStart);
    assert_eq!(intents[&second], InputIntent::QueuedTurn);
    assert!(chat.state.lock().await.active.is_none(), "profile occupancy also queues an otherwise idle chat");
    drop(held);
    tokio::time::timeout(Duration::from_secs(3), async {
        let mut completed = 0;
        while completed < 2 {
            if matches!(events.recv().await.unwrap(), ProviderRuntimeEvent::TurnCompleted { .. }) {
                completed += 1;
            }
        }
    }).await.unwrap();
    // A fresh manual send can also start immediately ahead of a stopped queue.
    tokio::time::timeout(Duration::from_secs(3), async {
        while runtime.queue.lock().await.running { tokio::task::yield_now().await; }
    }).await.unwrap();
    let held = runtime.operation.lock().await;
    {
        let mut queue = runtime.queue.lock().await;
        queue.holds.entry(ThreadId("thread".into())).or_default().hold();
        queue.jobs.push_back(Job {
            id: "stopped-queue".into(), cancel_epoch: chat.state.lock().await.cancel_epoch,
            chat: chat.clone(), input: turn("thread", "held follow-up"),
        });
    }
    provider.send_turn(turn("thread", "idle-again")).await.unwrap();
    loop {
        if let ProviderRuntimeEvent::TurnQueued { provenance, .. } = events.recv().await.unwrap() {
            assert_eq!(provenance.input_intent, InputIntent::TurnStart);
            break;
        }
    }
    drop(held);
    provider.stop_session(ThreadId("thread".into())).await.unwrap();
    runtime.child.shutdown().await.unwrap();
    task.abort(); let _ = task.await;
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn review_r2_denied_hermes_job_preserves_healthy_chat_and_native_followup() {
    let (_root, provider, runtime, chat, task) = review_pump_fixture().await;
    let mut rx = provider.inner.events.subscribe();
    // Deterministic busy-profile barrier: queue both inputs before pump ownership.
    let held = runtime.operation.lock().await;
    runtime.queue.lock().await.running = true;
    let authority = Arc::new(ReviewDispatchAuthority::default());
    let mut outside = turn("thread", "never-dispatch-q1"); outside.turn_checkpoint=Some(authority.clone());
    let q1 = provider.send_turn(outside).await.unwrap().queued_id.unwrap();
    let q2 = provider.send_turn(turn("thread", "native-q2")).await.unwrap().queued_id.unwrap();
    authority.revoked.store(true, std::sync::atomic::Ordering::SeqCst);
    drop(held);
    tokio::time::timeout(Duration::from_secs(3), provider.inner.clone().pump(runtime.clone())).await.unwrap();
    let mut events = vec![]; while let Ok(e) = rx.try_recv() { events.push(e); }
    let healthy = provider.has_session(&ThreadId("thread".into())).await;
    let error = chat.state.lock().await.error.clone();
    let active = chat.state.lock().await.active.clone();
    runtime.child.shutdown().await.unwrap(); task.abort(); let _ = task.await;
    assert!(healthy, "input authority denial must not make has_session false: {events:?}");
    assert!(error.is_none(), "input denial poisoned healthy chat: {error:?}");
    assert!(active.is_none(), "denied claim must be released");
    assert!(!events.iter().any(|e| matches!(e, ProviderRuntimeEvent::SessionStateChanged {status:SessionStatus::Error {..}, ..})), "input rejection is not session-fatal: {events:?}");
    assert!(events.iter().any(|e| matches!(e, ProviderRuntimeEvent::QueuedTurnCancelled {queued_id, ..} if queued_id == &q1)));
    assert!(!events.iter().any(|e| matches!(e, ProviderRuntimeEvent::QueuedTurnDispatched {queued_id, ..} if queued_id == &q1)));
    assert!(events.iter().any(|e| matches!(e, ProviderRuntimeEvent::QueuedTurnDispatched {queued_id, ..} if queued_id == &q2)), "Q2 was lost: {events:?}");
    assert!(events.iter().any(|e| matches!(e, ProviderRuntimeEvent::ItemCompleted {item:CompletedItem::AssistantText {text}, ..} if text == "native-q2")), "Q2 never reached transport: {events:?}");
    assert_eq!(authority.prepared.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(authority.aborted.load(std::sync::atomic::Ordering::SeqCst), 1);
    assert_eq!(authority.committed.load(std::sync::atomic::Ordering::SeqCst), 0);
}

#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn review_r2_transport_failure_remains_chat_fatal_and_cancels_followup() {
    let (_root, provider, runtime, chat, task) = review_pump_fixture().await;
    let mut rx=provider.inner.events.subscribe();
    runtime.queue.lock().await.running=true;
    let q1=provider.send_turn(turn("thread", "review-runtime-fatal")).await.unwrap().queued_id.unwrap();
    let q2=provider.send_turn(turn("thread", "native-q2")).await.unwrap().queued_id.unwrap();
    tokio::time::timeout(Duration::from_secs(3), provider.inner.clone().pump(runtime.clone())).await.unwrap();
    let mut events=vec![]; while let Ok(event)=rx.try_recv() { events.push(event); }
    assert!(runtime.child.is_alive(), "RPC failure control must not be a child-exit fixture");
    assert!(!provider.has_session(&ThreadId("thread".into())).await);
    assert!(chat.state.lock().await.error.as_deref().unwrap().contains("synthetic runtime transport failure"));
    assert!(events.iter().any(|e| matches!(e, ProviderRuntimeEvent::QueuedTurnDispatched {queued_id, ..} if queued_id == &q1)));
    assert!(events.iter().any(|e| matches!(e, ProviderRuntimeEvent::QueuedTurnCancelled {queued_id, ..} if queued_id == &q2)));
    assert!(!events.iter().any(|e| matches!(e, ProviderRuntimeEvent::QueuedTurnDispatched {queued_id, ..} if queued_id == &q2)));
    assert!(events.iter().any(|e| matches!(e, ProviderRuntimeEvent::SessionStateChanged {status:SessionStatus::Error {..}, ..})));
    runtime.child.shutdown().await.unwrap(); task.abort(); let _=task.await;
}

// The peer is a Python script made executable with Unix permissions.
#[cfg(unix)]
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn orchestration_message_hermes_stop_holds_queue_but_allows_fresh_native_work() {
    use std::os::unix::fs::PermissionsExt;
    let peer=tempfile::tempdir().unwrap();let binary=peer.path().join("peer.py");
    std::fs::write(&binary,include_str!("../../../tests/helpers/agent_control_acp_peer.py")).unwrap();
    std::fs::set_permissions(&binary,std::fs::Permissions::from_mode(0o700)).unwrap();
    let (_root, provider, runtime, _chat, task) = review_pump_fixture_with_binary(Some(binary)).await;
    let mut rx=provider.inner.events.subscribe();
    runtime.queue.lock().await.running=true;
    provider.send_turn(turn("thread", "review-hold")).await.unwrap();
    let inner=provider.inner.clone(); let r=runtime.clone();
    let pump=tokio::spawn(async move { inner.pump(r).await });
    tokio::time::timeout(Duration::from_secs(3), async {
        loop { if matches!(rx.recv().await.unwrap(), ProviderRuntimeEvent::RequestOpened {..}) { break; } }
    }).await.unwrap();
    let q2=provider.send_turn(turn("thread", "never-dispatch-q2")).await.unwrap().queued_id.unwrap();
    provider.interrupt_turn(ThreadId("thread".into()), None).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), pump).await.unwrap().unwrap();
    let mut cancelled=vec![]; while let Ok(e)=rx.try_recv() { cancelled.push(e); }
    assert!(!cancelled.iter().any(|e| matches!(e, ProviderRuntimeEvent::QueuedTurnCancelled {queued_id, ..} if queued_id == &q2)));
    assert!(runtime.queue.lock().await.jobs.iter().any(|job|job.id == q2));
    assert!(!cancelled.iter().any(|e| matches!(e, ProviderRuntimeEvent::QueuedTurnDispatched {queued_id, ..} if queued_id == &q2)));
    assert!(cancelled.iter().any(|e| matches!(e, ProviderRuntimeEvent::TurnCompleted {status:TurnStatus::Error {subtype, ..}, ..} if subtype == "cancelled")));
    assert!(provider.has_session(&ThreadId("thread".into())).await);
    runtime.queue.lock().await.running=true;
    provider.send_turn(turn("thread", "fresh-native-after-interrupt")).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), provider.inner.clone().pump(runtime.clone())).await.unwrap();
    let mut fresh=vec![]; while let Ok(e)=rx.try_recv() { fresh.push(e); }
    assert!(fresh.iter().any(|e| matches!(e, ProviderRuntimeEvent::ItemCompleted {item:CompletedItem::AssistantText {text}, ..} if text == "fresh-native-after-interrupt")));
    provider.stop_session(ThreadId("thread".into())).await.unwrap();
    assert!(!provider.has_session(&ThreadId("thread".into())).await);
    runtime.child.shutdown().await.unwrap(); task.abort(); let _=task.await;
}

fn start(thread: &str, cwd: &Path, profile: &Profile) -> StartSessionInput {
    serde_json::from_value(json!({"thread_id":thread,"cwd":cwd,"model":null,"resume_cursor":null,"permission_mode":null,"additional_directories":[],"env":null,"extra":{"hermes_profile":profile}})).unwrap()
}
fn turn(thread: &str, prompt: &str) -> SendTurnInput {
    serde_json::from_value(json!({"thread_id":thread,"text":prompt,"model_override":null})).unwrap()
}
fn test_binding(root: &Path) -> Binding {
    Binding {
        schema_version: 1,
        profile: profile::resolve(&std::env::current_exe().unwrap(), root, "default").unwrap(),
        thread_id: "thread".into(),
        workspace_id: Some("workspace".into()),
        // Match start_session's durable-path contract (Windows adds a verbatim prefix).
        cwd: root.canonicalize().unwrap(),
        acp_session_id: Some("stable".into()),
        current_native_id: Some("native".into()),
        root_native_id: Some("native".into()),
        model_override: None,
        permission_mode: None,
        resolved_model: Some("custom:fixture".into()),
        compatibility: "ready".into(),
        cleanup_pending: true,
    }
}
#[test]
fn hermes_durable_binding_provenance_and_cleanup_hold() {
    let root = tempfile::tempdir().unwrap();
    let db = crate::database::init_test_database();
    let mut b = test_binding(root.path());
    b.validate_cwd().unwrap();
    db.save_hermes_binding(&b).unwrap();
    b.provenance(&json!({"_meta":{"hermes":{"sessionProvenance":{"acpSessionId":"stable","currentHermesSessionId":"head-2","rootHermesSessionId":"native","future":true}}}})).unwrap();
    db.save_hermes_binding(&b).unwrap();
    assert_eq!(
        db.hermes_binding("thread")
            .unwrap()
            .unwrap()
            .current_native_id
            .as_deref(),
        Some("head-2")
    );
    assert!(db.hermes_cleanup_pending("workspace").unwrap());
    db.delete_agent_chat_session("thread").unwrap();
    assert!(db.hermes_cleanup_pending("workspace").unwrap());
    assert!(b
        .provenance(&json!({"_meta":{"hermes":{"sessionProvenance":{"acpSessionId":"other"}}}}))
        .is_err());
    let moved = root.path().join("missing");
    b.cwd = moved;
    assert!(b.validate_cwd().is_err());
}
#[test]
fn hermes_known_custom_resume_route_is_blocked() {
    assert!(durable_model("custom:fixture:gpt-4.1").is_err());
    assert!(durable_model("custom:model:opaque").is_err());
    assert!(durable_model("custom:gpt-4.1").is_ok());
    assert!(durable_model("openrouter:org/model").is_ok());
    assert!(durable_model("").is_err());
}

#[test]
fn hermes_archive_restore_reattaches_history_without_changing_native_binding() {
    let root = tempfile::tempdir().unwrap();
    let db = crate::database::init_test_database();
    let binding = test_binding(root.path());
    db.save_hermes_binding(&binding).unwrap();
    for (id, cwd, provider) in [
        ("thread", root.path().to_str().unwrap(), "hermes"),
        ("other-cwd", "/other", "hermes"),
        ("other-provider", root.path().to_str().unwrap(), "claude"),
    ] {
        db.upsert_agent_chat_session(id, "workspace", Some(cwd), provider)
            .unwrap();
    }
    db.restore_hermes_chat_history("workspace", "restored", root.path().to_str().unwrap())
        .unwrap();
    assert_eq!(
        db.get_agent_chat_session("thread").unwrap().workspace_id,
        "restored"
    );
    assert_eq!(
        db.get_agent_chat_session("other-cwd").unwrap().workspace_id,
        "workspace"
    );
    assert_eq!(
        db.get_agent_chat_session("other-provider")
            .unwrap()
            .workspace_id,
        "workspace"
    );
    let retained = db.hermes_binding("thread").unwrap().unwrap();
    assert_eq!(retained.acp_session_id, binding.acp_session_id);
    assert!(db
        .hermes_cleanup_pending_path(root.path().to_str().unwrap())
        .unwrap());
}
async fn finished(
    rx: &mut broadcast::Receiver<ProviderRuntimeEvent>,
    thread: &str,
) -> Vec<ProviderRuntimeEvent> {
    tokio::time::timeout(Duration::from_secs(120),async {
        let mut events=vec![];
        loop {let e=rx.recv().await.unwrap();let done=matches!(&e,ProviderRuntimeEvent::TurnCompleted {thread_id,..} if thread_id.0==thread);if let Ok(root) = std::env::var("CODEMUX_HERMES_TEST_ROOT") { use std::io::Write; let mut file = std::fs::OpenOptions::new().create(true).append(true).open(Path::new(&root).join("adapter-events.txt")).unwrap(); writeln!(file,"{e:?}").unwrap(); } events.push(e);if done{return events;}}
    }).await.expect("Hermes turn timed out")
}
fn success(events: &[ProviderRuntimeEvent]) {
    assert!(
        events.iter().any(|e| matches!(
            e,
            ProviderRuntimeEvent::TurnCompleted {
                status: TurnStatus::Success,
                ..
            }
        )),
        "{events:?}"
    );
}

/// Run using scripts/test-hermes-integration.py. Executes ONLY the installed official Hermes CLI.
#[tokio::test]
#[ignore = "requires an official Hermes installation, ACP dependencies and isolated loopback fixture"]
async fn official_runtime_contract() {
    let binary = std::env::var("CODEMUX_HERMES_TEST_BINARY")
        .expect("explicit official test binary required");
    let root = std::path::PathBuf::from(std::env::var("CODEMUX_HERMES_TEST_ROOT").unwrap());
    let coder = profile::resolve(Path::new(&binary), &root, "coder").unwrap();
    let research = profile::resolve(Path::new(&binary), &root, "research").unwrap();
    let a = root.join("work-a");
    let b = root.join("work-b");
    std::fs::create_dir_all(&a).unwrap();
    std::fs::create_dir_all(&b).unwrap();
    let mut db = Arc::new(crate::database::init_database().unwrap());
    let mut provider = HermesProvider::new(db.clone());
    let mut rx = provider.inner.events.subscribe();
    // No inference on this keyless profile: exercise the official catalog/session
    // and prove the adapter rejects a protocol-changing switch before dispatch.
    let free = profile::resolve(Path::new(&binary), &root, "free").unwrap();
    provider.start_session(start("free-route", &a, &free)).await.unwrap();
    let free_before = db.hermes_binding("free-route").unwrap().unwrap();
    assert!(provider.set_model(ThreadId("free-route".into()), "opencode-free:muse-spark-1.3-contributor-free".into()).await.unwrap_err().to_string().contains("API protocol"));
    let free_after = db.hermes_binding("free-route").unwrap().unwrap();
    assert_eq!(free_before.resolved_model, free_after.resolved_model);
    assert_eq!(free_before.acp_session_id, free_after.acp_session_id);
    let mut incompatible_start = start("free-incompatible-start", &a, &free);
    incompatible_start.model = Some("opencode-free:muse-spark-1.3-contributor-free".into());
    assert!(provider.start_session(incompatible_start).await.unwrap_err().to_string().contains("API protocol"));
    provider.disconnect(free).await.unwrap();
    let named = profile::resolve(Path::new(&binary), &root, "named").unwrap();
    let named_runtime = provider.inner.runtime(named.clone()).await.unwrap();
    let raw_catalog = named_runtime
        .child
        .request("session/new", json!({"cwd":a,"mcpServers":[]}))
        .await
        .unwrap();
    assert_eq!(
        raw_catalog
            .pointer("/models/currentModelId")
            .and_then(Value::as_str),
        Some("custom:gpt-5"),
        "original named-provider reproduction"
    );
    assert!(durable_catalog(&raw_catalog).is_err());
    assert!(provider
        .catalog(named.clone())
        .await
        .unwrap_err()
        .to_string()
        .contains("named provider"));
    for selected in [
        None,
        Some("custom:gpt-5"),
        Some("custom:fixture:gpt-4.1"),
        Some("openai:gpt-5"),
    ] {
        let mut input = start("named-blocked", &a, &named);
        input.model = selected.map(String::from);
        assert!(provider
            .start_session(input)
            .await
            .unwrap_err()
            .to_string()
            .contains("named provider"));
        assert!(db.hermes_binding("named-blocked").unwrap().is_none());
    }
    provider.disconnect(named).await.unwrap();

    provider
        .start_session(start("a", &a, &coder))
        .await
        .unwrap();
    provider
        .set_model(ThreadId("a".into()), "profile_default".into())
        .await
        .unwrap();
    provider
        .start_session(start("b", &b, &coder))
        .await
        .unwrap();
    provider
        .start_session(start("research", &b, &research))
        .await
        .unwrap();
    assert_eq!(
        provider.inner.runtimes.lock().await.len(),
        2,
        "one runtime per profile"
    );
    provider.send_turn(turn("a", "CWD")).await.unwrap();
    success(&finished(&mut rx, "a").await);
    assert_eq!(
        std::fs::read_to_string(a.join("cwd.txt")).unwrap().trim(),
        a.to_str().unwrap()
    );
    provider.send_turn(turn("b", "CWD")).await.unwrap();
    success(&finished(&mut rx, "b").await);
    assert_eq!(
        std::fs::read_to_string(b.join("cwd.txt")).unwrap().trim(),
        b.to_str().unwrap()
    );
    provider
        .set_permission_mode(ThreadId("b".into()), "accept_edits".into())
        .await
        .unwrap();
    provider
        .send_turn(turn("b", "EDIT mode-approved.txt"))
        .await
        .unwrap();
    success(&finished(&mut rx, "b").await);
    assert!(b.join("mode-approved.txt").is_file());
    assert_eq!(
        db.hermes_binding("b")
            .unwrap()
            .unwrap()
            .permission_mode
            .as_deref(),
        Some("accept_edits")
    );
    provider.send_turn(turn("a", "SLOW_STREAM")).await.unwrap();
    tokio::time::timeout(Duration::from_secs(60), async {
        loop { if matches!(rx.recv().await.unwrap(), ProviderRuntimeEvent::ContentDelta {thread_id,..} if thread_id.0 == "a") {break;} }
    }).await.unwrap();
    provider
        .interrupt_turn(ThreadId("a".into()), None)
        .await
        .unwrap();
    assert!(finished(&mut rx, "a").await.iter().any(|e| matches!(e, ProviderRuntimeEvent::TurnCompleted { status: TurnStatus::Error {subtype,..}, ..} if subtype == "cancelled")));
    provider.send_turn(turn("a", "MEMORY")).await.unwrap();
    success(&finished(&mut rx, "a").await);
    provider.send_turn(turn("a", "SKILL_CREATE")).await.unwrap();
    success(&finished(&mut rx, "a").await);
    provider.send_turn(turn("a", "SKILL_UPDATE")).await.unwrap();
    success(&finished(&mut rx, "a").await);
    assert!(coder.home.join("memories/MEMORY.md").is_file());
    assert!(
        std::fs::read_to_string(coder.home.join("skills/synthetic-check/SKILL.md"))
            .unwrap()
            .contains("Violet procedure")
    );
    assert!(!research.home.join("memories/MEMORY.md").is_file());
    provider
        .send_turn(turn("a", "MEMORY_UPDATE"))
        .await
        .unwrap();
    success(&finished(&mut rx, "a").await);
    assert!(
        std::fs::read_to_string(coder.home.join("memories/MEMORY.md"))
            .unwrap()
            .contains("violet tests only")
    );

    // Approval deny must not mutate the worktree; pending option IDs are Hermes-owned.
    provider
        .send_turn(turn("a", "EDIT denied.txt"))
        .await
        .unwrap();
    let request = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let ProviderRuntimeEvent::RequestOpened { request_id, .. } = rx.recv().await.unwrap()
            {
                break request_id;
            }
        }
    })
    .await
    .unwrap();
    // A *new* same-profile chat waits behind approval; a new profile must not
    // wait for that startup. Poll explicitly to establish the blocked ordering.
    let mut waiting = Box::pin(provider.start_session(start("waiting-a", &a, &coder)));
    assert!(futures_util::poll!(&mut waiting).is_pending());
    let independent = profile::resolve(Path::new(&binary), &root, "independent").unwrap();
    let independent_start = async {
        let (one, two) = tokio::join!(
            provider.start_session(start("new-profile", &b, &independent)),
            provider.start_session(start("new-profile", &b, &independent)),
        );
        assert_eq!(
            usize::from(one.is_ok()) + usize::from(two.is_ok()),
            1,
            "duplicate startup must create exactly one session"
        );
    };
    tokio::time::timeout(Duration::from_secs(45), independent_start)
        .await
        .expect("profile B startup blocked by A");
    provider
        .send_turn(turn("new-profile", "INDEPENDENT_START"))
        .await
        .unwrap();
    success(&finished(&mut rx, "new-profile").await);
    // A blocked approval holds this profile only. A sibling queues and can be
    // cancelled without dispatch; a different profile still completes.
    let queued = provider
        .send_turn(turn("b", "EDIT never-dispatched.txt"))
        .await
        .unwrap()
        .queued_id
        .unwrap();
    provider
        .send_turn(turn("research", "ISOLATION"))
        .await
        .unwrap();
    success(&finished(&mut rx, "research").await);
    assert!(!b.join("never-dispatched.txt").exists());
    assert!(provider
        .cancel_queued_turn(ThreadId("b".into()), queued)
        .await
        .unwrap());
    let stopped = provider
        .send_turn(turn("b", "EDIT stopped-queued.txt"))
        .await
        .unwrap()
        .queued_id
        .unwrap();
    provider
        .interrupt_turn(ThreadId("b".into()), None)
        .await
        .unwrap();
    assert!(!provider
        .cancel_queued_turn(ThreadId("b".into()), stopped)
        .await
        .unwrap());
    provider
        .respond_to_request(
            ThreadId("a".into()),
            request.clone(),
            ApprovalDecision::Deny {
                message: "test deny".into(),
            },
        )
        .await
        .unwrap();
    finished(&mut rx, "a").await;
    assert!(!a.join("denied.txt").exists());
    assert!(!b.join("stopped-queued.txt").exists());
    waiting.as_mut().await.unwrap();
    drop(waiting);
    provider
        .stop_session(ThreadId("waiting-a".into()))
        .await
        .unwrap();
    provider
        .stop_session(ThreadId("new-profile".into()))
        .await
        .unwrap();
    provider.disconnect(independent).await.unwrap();

    assert!(provider
        .respond_to_request(
            ThreadId("a".into()),
            request,
            ApprovalDecision::AllowForSession
        )
        .await
        .is_err());
    provider
        .send_turn(turn("a", "EDIT allowed.txt"))
        .await
        .unwrap();
    let request = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let ProviderRuntimeEvent::RequestOpened { request_id, .. } = rx.recv().await.unwrap()
            {
                break request_id;
            }
        }
    })
    .await
    .unwrap();
    provider
        .respond_to_request(
            ThreadId("a".into()),
            request,
            ApprovalDecision::Allow {
                updated_input: None,
                updated_permissions: None,
            },
        )
        .await
        .unwrap();
    success(&finished(&mut rx, "a").await);
    assert!(a.join("allowed.txt").exists());
    provider
        .send_turn(turn("a", "EDIT cancelled.txt"))
        .await
        .unwrap();
    let stale = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let ProviderRuntimeEvent::RequestOpened { request_id, .. } = rx.recv().await.unwrap()
            {
                break request_id;
            }
        }
    })
    .await
    .unwrap();
    provider
        .interrupt_turn(ThreadId("a".into()), None)
        .await
        .unwrap();
    let cancelled = finished(&mut rx, "a").await;
    assert!(cancelled.iter().any(|e| matches!(e, ProviderRuntimeEvent::TurnCompleted { status: TurnStatus::Error {subtype,..}, ..} if subtype == "cancelled")));
    assert!(!a.join("cancelled.txt").exists());
    assert!(provider
        .respond_to_request(
            ThreadId("a".into()),
            stale,
            ApprovalDecision::AllowForSession
        )
        .await
        .is_err());
    // Select an advertised model explicitly and verify effective native state.
    let selected = db
        .hermes_binding("b")
        .unwrap()
        .unwrap()
        .resolved_model
        .unwrap();
    provider
        .set_model(ThreadId("b".into()), selected.clone())
        .await
        .unwrap();
    assert_eq!(
        db.hermes_binding("b").unwrap().unwrap().model_override,
        Some(selected)
    );
    // Closing one chat cannot kill the shared profile child or a sibling's native session.
    let original = db
        .hermes_binding("b")
        .unwrap()
        .unwrap()
        .acp_session_id
        .unwrap();
    provider.stop_session(ThreadId("a".into())).await.unwrap();
    provider.send_turn(turn("b", "PING")).await.unwrap();
    success(&finished(&mut rx, "b").await);
    provider.stop_session(ThreadId("b".into())).await.unwrap();
    provider.disconnect(coder.clone()).await.unwrap();
    provider.disconnect(research.clone()).await.unwrap();
    drop(provider);
    drop(db);
    db = Arc::new(crate::database::init_database().unwrap());
    provider = HermesProvider::new(db.clone());
    rx = provider.inner.events.subscribe();
    let mut resumed = start("b", &b, &coder);
    resumed.extra = Value::Null;
    // Offline UI intent overrides the old durable accept_edits binding.
    resumed.permission_mode = Some("default".into());
    resumed.model = Some("custom:fixture-coder".into());

    provider.start_session(resumed).await.unwrap();
    assert_eq!(
        db.hermes_binding("b")
            .unwrap()
            .unwrap()
            .acp_session_id
            .as_deref(),
        Some(original.as_str())
    );
    provider
        .send_turn(turn("b", "AFTER_RESTART"))
        .await
        .unwrap();
    success(&finished(&mut rx, "b").await);
    assert_eq!(
        db.hermes_binding("b")
            .unwrap()
            .unwrap()
            .permission_mode
            .as_deref(),
        Some("default")
    );
    assert_eq!(
        db.hermes_binding("b")
            .unwrap()
            .unwrap()
            .model_override
            .as_deref(),
        Some("custom:fixture-coder")
    );
    provider
        .send_turn(turn("b", "EDIT offline-denied.txt"))
        .await
        .unwrap();
    let offline_request = tokio::time::timeout(Duration::from_secs(60), async {
        loop {
            if let ProviderRuntimeEvent::RequestOpened { request_id, .. } = rx.recv().await.unwrap()
            {
                break request_id;
            }
        }
    })
    .await
    .expect("offline approval-required intent was ignored");
    provider
        .respond_to_request(
            ThreadId("b".into()),
            offline_request,
            ApprovalDecision::Deny {
                message: "offline policy regression".into(),
            },
        )
        .await
        .unwrap();
    finished(&mut rx, "b").await;
    assert!(!b.join("offline-denied.txt").exists());
    // Unexpected child loss is recoverable without silently creating a new chat.
    let runtime = provider
        .chat(&ThreadId("b".into()))
        .await
        .unwrap()
        .runtime
        .clone();
    runtime.child.shutdown().await.unwrap();
    assert!(!provider.has_session(&ThreadId("b".into())).await);
    provider
        .start_session(start("b", &b, &coder))
        .await
        .unwrap();
    assert_eq!(
        db.hermes_binding("b")
            .unwrap()
            .unwrap()
            .acp_session_id
            .as_deref(),
        Some(original.as_str())
    );
    provider
        .send_turn(turn("b", "AFTER_CHILD_LOSS"))
        .await
        .unwrap();
    success(&finished(&mut rx, "b").await);
    provider
        .start_session(start("fresh", &a, &coder))
        .await
        .unwrap();
    provider
        .send_turn(turn("fresh", "FRESH_MEMORY_SKILLS"))
        .await
        .unwrap();
    success(&finished(&mut rx, "fresh").await);
    provider
        .stop_session(ThreadId("fresh".into()))
        .await
        .unwrap();
    provider.stop_session(ThreadId("b".into())).await.unwrap();
    std::fs::rename(&b, root.join("moved-worktree")).unwrap();
    assert!(provider
        .start_session(start("b", &b, &coder))
        .await
        .unwrap_err()
        .to_string()
        .contains("cwd"));
    provider.disconnect(coder).await.unwrap();
    provider.disconnect(research).await.unwrap();
}

#[tokio::test]
async fn hermes_workspace_delete_is_blocked_even_with_force() {
    let root = tempfile::tempdir().unwrap();
    let sentinel = root.path().join("retained.txt");
    std::fs::write(&sentinel, "retained").unwrap();
    let db = crate::database::init_test_database();
    let binding = test_binding(root.path());
    db.save_hermes_binding(&binding).unwrap();
    let state = crate::state::AppStateStore::default();
    let restored = state.create_workspace_with_layout(
        root.path().to_path_buf(),
        crate::state::WorkspacePresetLayout::Single,
    );
    let app = tauri::test::mock_app();
    for workspace in ["workspace".to_string(), restored.0.clone()] {
        let error = crate::commands::workspace::close_workspace_with_worktree_impl(
            app.handle().clone(),
            &state,
            &db,
            workspace,
            true,
            Some(true),
            Some(true),
        )
        .await
        .unwrap_err();
        assert!(error.contains("Hermes worktree cleanup pending"), "{error}");
        assert!(sentinel.is_file());
        assert!(state
            .snapshot()
            .workspaces
            .iter()
            .any(|w| w.workspace_id == restored));
    }
    use tauri::Manager;
    app.manage(db);
    let error = crate::commands::git::remove_worktree(
        app.state(),
        root.path().display().to_string(),
        None,
        Some(true),
    )
    .await
    .unwrap_err();
    assert!(error.contains("Hermes worktree cleanup pending"));
    assert!(sentinel.is_file());
}

/// The close path must not hold the lifecycle lock across teardown, yet a
/// hold committed after teardown and before the delete must still win.
#[tokio::test]
async fn hermes_deletion_rechecks_cleanup_hold_under_lifecycle_lock() {
    use tauri::Manager;
    const TEST: &str = "agent_provider::hermes::tests::hermes_deletion_rechecks_cleanup_hold_under_lifecycle_lock";
    if crate::test_isolation::isolated(TEST) {
        return;
    }

    let root = tempfile::tempdir().unwrap();
    let repo = root.path().join("repo");
    let work = root.path().join("work");
    std::fs::create_dir(&repo).unwrap();
    for args in [
        vec!["init", "-b", "main"],
        vec![
            "-c",
            "user.name=Synthetic",
            "-c",
            "user.email=synthetic@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "fixture",
        ],
        vec!["worktree", "add", "-b", "fixture", work.to_str().unwrap()],
    ] {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let app = tauri::test::mock_app();
    app.manage(crate::state::AppStateStore::default());
    app.manage(crate::database::DatabaseStore::test_file(
        &root.path().join("state.sqlite"),
    ));
    app.manage(crate::terminal::PtyState::default());
    let state = app.state::<crate::state::AppStateStore>();
    let db = app.state::<crate::database::DatabaseStore>();
    let workspace = state.create_workspace_at_path(work.clone());
    state.set_workspace_worktree(&workspace.0, work.display().to_string(), "fixture".into());
    let starting = WORKTREE_LIFECYCLE.lock().await;
    let deleting = crate::commands::workspace::close_workspace_with_worktree_impl(
        app.handle().clone(),
        &state,
        &db,
        workspace.0.clone(),
        true,
        None,
        Some(true),
    );
    tokio::pin!(deleting);
    // Everything before the delete, including the state close, proceeds
    // while a Hermes start holds the lock.
    let workspace_closed = async {
        while state.find_workspace(&workspace.0).is_some() {
            tokio::time::sleep(Duration::from_millis(5)).await;
        }
    };
    tokio::select! {
        biased;
        result = &mut deleting => panic!("Deletion completed before the lifecycle hold was recorded: {result:?}"),
        closed = tokio::time::timeout(Duration::from_secs(5), workspace_closed) => {
            closed.expect("Workspace close should finish while Hermes holds the lifecycle lock");
        }
    }
    let mut binding = test_binding(root.path());
    binding.workspace_id = None;
    binding.cwd = work.canonicalize().unwrap();
    db.save_hermes_binding(&binding).unwrap();
    drop(starting);
    assert!(deleting
        .await
        .unwrap_err()
        .contains("Hermes worktree cleanup pending"));
    assert!(work.is_dir());
}

/// An executable that exits non-zero without reading stdin. Windows has no
/// `/bin/false`, and std runs a `.cmd` through cmd.exe.
fn failing_executable(dir: &Path) -> std::path::PathBuf {
    if cfg!(windows) {
        let script = dir.join("fail.cmd");
        std::fs::write(&script, "@exit /b 1\r\n").unwrap();
        script
    } else {
        "/bin/false".into()
    }
}

/// The failing executable is a transport-failure fixture, never a substitute Hermes.
#[tokio::test]
async fn hermes_failed_initialization_does_not_hold_worktree() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(
        root.path().join("config.yaml"),
        "model:\n  provider: custom\n",
    )
    .unwrap();
    let profile = profile::resolve(&failing_executable(root.path()), root.path(), "default").unwrap();
    let repo = root.path().join("repo");
    let work = root.path().join("work");
    std::fs::create_dir(&repo).unwrap();
    for args in [
        vec!["init", "-b", "main"],
        vec![
            "-c",
            "user.name=Synthetic",
            "-c",
            "user.email=synthetic@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "fixture",
        ],
        vec!["worktree", "add", "-b", "fixture", work.to_str().unwrap()],
    ] {
        let output = std::process::Command::new("git")
            .arg("-C")
            .arg(&repo)
            .args(args)
            .output()
            .unwrap();
        assert!(
            output.status.success(),
            "{}",
            String::from_utf8_lossy(&output.stderr)
        );
    }
    let db = Arc::new(crate::database::init_test_database());
    let provider = HermesProvider::new(db.clone());
    for _ in 0..2 {
        let mut input = start("failed", &work, &profile);
        input.workspace_id = Some("failed-workspace".into());
        assert!(provider
            .start_session(input)
            .await
            .unwrap_err()
            .to_string()
            .contains("initialize"));
        let binding = db.hermes_binding("failed").unwrap().unwrap();
        assert!(!binding.cleanup_pending);
        assert!(binding.acp_session_id.is_none());
        assert!(!db.hermes_cleanup_pending("failed-workspace").unwrap());
        assert!(!db
            .hermes_cleanup_pending_path(root.path().to_str().unwrap())
            .unwrap());
    }
    // Exercise the real destructive command on a disposable Git worktree.
    use tauri::Manager;
    drop(provider);
    let db = Arc::try_unwrap(db).ok().unwrap();
    let app = tauri::test::mock_app();
    app.manage(db);
    crate::commands::git::remove_worktree(
        app.state(),
        work.display().to_string(),
        None,
        Some(true),
    )
    .await
    .unwrap();
    assert!(!work.exists());
    let db = app.state::<crate::database::DatabaseStore>();
    assert!(!db.hermes_cleanup_pending("failed-workspace").unwrap());
}

#[test]
fn hermes_named_route_config_and_aliases_fail_closed() {
    let root = tempfile::tempdir().unwrap();
    let profile =
        profile::resolve(&std::env::current_exe().unwrap(), root.path(), "default").unwrap();
    for config in [
        "model: {provider: 'custom:fixture'}",
        "model: {provider: custom}\nproviders: {fixture: {models: [gpt-5]}}",
        "model: {provider: custom}\ncustom_providers: [{name: fixture}]",
    ] {
        std::fs::write(root.path().join("config.yaml"), config).unwrap();
        assert!(durable_profile(&profile).is_err());
    }
    std::fs::write(root.path().join("config.yaml"), "model: {provider: custom}").unwrap();
    assert!(durable_profile(&profile).is_ok());
    assert!(durable_catalog(&json!({"models":{"currentModelId":"custom:gpt-5", "availableModels":[{"modelId":"custom:fixture:gpt-5"},{"modelId":"openai:gpt-5"}]}})).is_err());
}

#[test]
fn hermes_offline_intent_is_atomic_with_binding() {
    let root = tempfile::tempdir().unwrap();
    let db = crate::database::init_test_database();
    let mut binding = test_binding(root.path());
    binding.permission_mode = Some("accept_edits".into());
    db.save_hermes_binding(&binding).unwrap();
    db.upsert_agent_chat_session(
        "thread",
        "workspace",
        Some(root.path().to_str().unwrap()),
        "hermes",
    )
    .unwrap();
    db.update_hermes_intent("thread", Some("custom:other-model"), Some("default"))
        .unwrap();
    let generic = db.get_agent_chat_session("thread").unwrap();
    assert_eq!(generic.model.as_deref(), Some("custom:other-model"));
    assert_eq!(generic.permission_mode.as_deref(), Some("default"));
    let updated = db.hermes_binding("thread").unwrap().unwrap();
    assert_eq!(
        updated.model_override.as_deref(),
        Some("custom:other-model")
    );
    assert_eq!(updated.permission_mode.as_deref(), Some("default"));
    assert_eq!(updated.resolved_model, binding.resolved_model);
    assert_eq!(updated.acp_session_id, binding.acp_session_id);
    assert!(updated.cleanup_pending);
}

#[test]
fn hermes_free_model_switch_rejects_protocol_changes() {
    let chat = "opencode-free:deepseek-v4-flash-free";
    let responses = "opencode-free:muse-spark-1.3-contributor-free";
    let messages = "opencode-free:qwen-free";
    for (from, to) in [(chat, responses), (responses, chat), (chat, messages), (messages, responses)] {
        assert!(durable_model_change(Some(from), to).is_err());
    }
    assert!(durable_model_change(Some(chat), "opencode-free:mimo-v2.5-free").is_ok());
    assert!(durable_model_change(Some(responses), "opencode-free:muse-spark-1.2-contributor-free").is_ok());
    assert!(durable_model_change(Some(chat), chat).is_ok());
    assert!(durable_model_change(Some(chat), "profile_default").is_ok());
    // Different providers cause official ACP to resolve a new endpoint/protocol.
    assert!(durable_model_change(Some("custom:fixture"), responses).is_ok());
}

#[test]
fn hermes_offline_free_model_change_fails_without_mutating_binding() {
    let root = tempfile::tempdir().unwrap();
    std::fs::write(root.path().join("config.yaml"), "model:\n  provider: opencode-free\n  default: deepseek-v4-flash-free\n").unwrap();
    let db = Arc::new(crate::database::init_test_database());
    let mut binding = test_binding(root.path());
    binding.resolved_model = Some("opencode-free:deepseek-v4-flash-free".into());
    db.save_hermes_binding(&binding).unwrap();
    let provider = HermesProvider::new(db.clone());
    assert!(provider.validate_intent("thread", Some("opencode-free:muse-spark-1.3-contributor-free"), None).is_err());
    let retained = db.hermes_binding("thread").unwrap().unwrap();
    assert_eq!(retained.model_override, binding.model_override);
    assert_eq!(retained.resolved_model, binding.resolved_model);
    assert_eq!(retained.acp_session_id, binding.acp_session_id);
    assert!(provider.validate_intent("thread", Some("opencode-free:mimo-v2.5-free"), None).is_ok());
}

#[cfg(unix)]
#[tokio::test(flavor="multi_thread",worker_threads=2)]
async fn review_r2_hermes_child_exit_settles_delivery_attention() {
    use std::os::unix::fs::PermissionsExt;
    use tauri::Manager;
    let peer=tempfile::tempdir().unwrap();
    let binary=peer.path().join("exit-peer.py");
    std::fs::write(&binary,"#!/usr/bin/env python3\nimport sys\nsys.stdin.readline()\nsys.exit(7)\n").unwrap();
    std::fs::set_permissions(&binary,std::fs::Permissions::from_mode(0o700)).unwrap();
    let (_root,provider,runtime,_chat,task)=review_pump_fixture_with_binary(Some(binary)).await;
    let app=tauri::test::mock_app();
    app.manage(crate::database::init_test_database());
    app.manage(crate::commands::agent_chat::SubagentTracker::default());
    app.manage(crate::commands::agent_chat::RunActivityTracker::default());
    app.manage(crate::commands::agent_chat::AgentChatChannelRegistry::default());
    let db=app.state::<crate::database::DatabaseStore>();
    db.upsert_agent_chat_session("thread","workspace",None,"hermes").unwrap();
    db.admit_message_delivery("unanswered","thread","unanswered",&json!({"origin":"controller","provider":"hermes"}),"epoch",0,None,true).unwrap();
    runtime.queue.lock().await.running=true;
    let mut input=turn("thread","unanswered prompt");
    input.turn_checkpoint=Some(Arc::new(crate::agent_control::delivery::DeliveryCheckpoint {app:app.handle().clone(),id:"unanswered".into(),thread:"thread".into(),provider:ProviderKind::Hermes,inner:None,release_queue:false,admitted_generation:0,resumed_ids:vec![]}));
    provider.send_turn(input).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3),provider.inner.clone().pump(runtime.clone())).await.unwrap();
    let row=db.message_delivery("unanswered").unwrap().unwrap();
    runtime.child.shutdown().await.unwrap();task.abort();let _=task.await;
    assert!(row.attempted);
    assert_eq!(row.state,"held_unknown");
    assert_eq!(db.thread_message_delivery_attention("thread").unwrap().len(),1);
    assert!(!db.has_inflight_message_deliveries("thread").unwrap());
}

#[cfg(unix)]
#[tokio::test(flavor="multi_thread",worker_threads=2)]
async fn review_r2_hermes_cancellation_timeout_settles_delivery_attention() {
    use std::os::unix::fs::PermissionsExt;
    use tauri::Manager;
    let peer=tempfile::tempdir().unwrap();
    let binary=peer.path().join("unanswered-peer.py");
    std::fs::write(&binary,"#!/usr/bin/env python3\nimport sys,pathlib\nsys.stdin.readline()\npathlib.Path(__file__).with_suffix('.ready').write_text('ready')\nfor line in sys.stdin: pass\n").unwrap();
    std::fs::set_permissions(&binary,std::fs::Permissions::from_mode(0o700)).unwrap();
    let (_root,provider,runtime,chat,task)=review_pump_fixture_with_binary(Some(binary.clone())).await;
    let app=tauri::test::mock_app();
    app.manage(crate::database::init_test_database());
    app.manage(crate::commands::agent_chat::SubagentTracker::default());
    app.manage(crate::commands::agent_chat::RunActivityTracker::default());
    app.manage(crate::commands::agent_chat::AgentChatChannelRegistry::default());
    let db=app.state::<crate::database::DatabaseStore>();
    db.upsert_agent_chat_session("thread","workspace",None,"hermes").unwrap();
    db.admit_message_delivery("unanswered","thread","unanswered",&json!({"origin":"controller","provider":"hermes"}),"epoch",0,None,true).unwrap();
    runtime.queue.lock().await.running=true;
    let mut input=turn("thread","unanswered prompt");
    input.turn_checkpoint=Some(Arc::new(crate::agent_control::delivery::DeliveryCheckpoint {app:app.handle().clone(),id:"unanswered".into(),thread:"thread".into(),provider:ProviderKind::Hermes,inner:None,release_queue:false,admitted_generation:0,resumed_ids:vec![]}));
    provider.send_turn(input).await.unwrap();
    let pump=tokio::spawn({let inner=provider.inner.clone();let runtime=runtime.clone();async move {inner.pump(runtime).await}});
    tokio::time::timeout(Duration::from_secs(3),async {
        while !binary.with_extension("ready").exists() {tokio::time::sleep(Duration::from_millis(5)).await;}
    }).await.unwrap();
    let active=chat.state.lock().await.active.clone();
    let interrupted=provider.interrupt_turn(ThreadId("thread".into()),active).await;
    // Inspect before teardown can settle the unanswered prompt itself.
    let row=db.message_delivery("unanswered").unwrap().unwrap();
    let attention=db.thread_message_delivery_attention("thread").unwrap();
    runtime.child.shutdown().await.unwrap();
    tokio::time::timeout(Duration::from_secs(3),pump).await.unwrap().unwrap();
    task.abort();let _=task.await;
    assert!(interrupted.unwrap_err().to_string().contains("cancellation has not completed"));
    assert!(row.attempted);
    assert_eq!(row.state,"held_unknown");
    assert_eq!(attention.len(),1);
}

#[tokio::test(flavor="multi_thread",worker_threads=2)]
async fn orchestration_message_hermes_failed_human_release_preserves_stop_hold() {
    let (_root,provider,runtime,_chat,task)=review_pump_fixture().await;
    let mut events=provider.inner.events.subscribe();
    runtime.queue.lock().await.running=true;
    provider.interrupt_turn(ThreadId("thread".into()),None).await.unwrap();
    let mut machine=turn("thread","held B");
    machine.turn_checkpoint=Some(Arc::new(crate::agent_provider::queue_hold::TestCheckpoint {release:false,held:Default::default()}));
    let b=provider.send_turn(machine).await.unwrap().queued_id.unwrap();
    let revoked=Arc::new(ReviewDispatchAuthority::default());revoked.revoked.store(true,std::sync::atomic::Ordering::SeqCst);
    let mut human=turn("thread","failed human C");human.turn_checkpoint=Some(revoked);
    let c=provider.send_turn(human).await.unwrap().queued_id.unwrap();
    tokio::time::timeout(Duration::from_secs(3),provider.inner.clone().pump(runtime.clone())).await.unwrap();
    assert!(runtime.queue.lock().await.jobs.iter().any(|j|j.id==b));
    let mut seen=vec![];while let Ok(e)=events.try_recv(){seen.push(e);}
    assert!(seen.iter().any(|e|matches!(e,ProviderRuntimeEvent::QueuedTurnCancelled {queued_id,..} if queued_id==&c)));
    assert!(!seen.iter().any(|e|matches!(e,ProviderRuntimeEvent::QueuedTurnDispatched {queued_id,..} if queued_id==&b)));
    runtime.child.shutdown().await.unwrap();task.abort();let _=task.await;
}

#[tokio::test(flavor="multi_thread",worker_threads=2)]
async fn orchestration_message_hermes_failed_release_reholds_durable_rows_before_next_pump() {
    use tauri::Manager;
    let (_root,provider,runtime,_chat,task)=review_pump_fixture().await;
    let app=tauri::test::mock_app();app.manage(crate::database::init_test_database());
    let db=app.state::<crate::database::DatabaseStore>();
    db.upsert_agent_chat_session("thread","workspace",None,"hermes").unwrap();
    runtime.queue.lock().await.running=true;
    provider.interrupt_turn(ThreadId("thread".into()),None).await.unwrap();
    db.admit_message_delivery("B","thread","B",&json!({"origin":"controller"}),"epoch",0,None,true).unwrap();
    let mut b=turn("thread","held B");
    b.turn_checkpoint=Some(Arc::new(crate::agent_control::delivery::DeliveryCheckpoint {
        app:app.handle().clone(),id:"B".into(),thread:"thread".into(),provider:ProviderKind::Hermes,inner:None,
        release_queue:false,admitted_generation:0,resumed_ids:vec![],
    }));
    let b=provider.send_turn(b).await.unwrap().queued_id.unwrap();
    db.finish_message_delivery("B","queued",Some(&json!({"queued_id":b})),None).unwrap();
    db.stop_message_deliveries("thread").unwrap();
    let resumed_ids=db.resume_message_delivery_thread("thread").unwrap();
    db.admit_message_delivery("D","thread","D",&json!({"origin":"user"}),"epoch",1,None,true).unwrap();
    let revoked=Arc::new(ReviewDispatchAuthority::default());revoked.revoked.store(true,std::sync::atomic::Ordering::SeqCst);
    let mut d=turn("thread","failed D");
    d.turn_checkpoint=Some(Arc::new(crate::agent_control::delivery::DeliveryCheckpoint {
        app:app.handle().clone(),id:"D".into(),thread:"thread".into(),provider:ProviderKind::Hermes,inner:Some(revoked),
        release_queue:true,admitted_generation:1,resumed_ids,
    }));
    let d=provider.send_turn(d).await.unwrap().queued_id.unwrap();
    db.finish_message_delivery("D","queued",Some(&json!({"queued_id":d})),None).unwrap();
    tokio::time::timeout(Duration::from_secs(3),provider.inner.clone().pump(runtime.clone())).await.unwrap();
    let row=db.message_delivery("B").unwrap().unwrap();
    assert_eq!(row.state,"held");assert_eq!(row.hold_reason.as_deref(),Some("stop"));assert!(!row.attempted);
    let mut machine=turn("thread","fresh machine C");
    machine.turn_checkpoint=Some(Arc::new(crate::agent_provider::queue_hold::TestCheckpoint {release:false,held:Default::default()}));
    provider.send_turn(machine).await.unwrap();
    assert!(runtime.queue.lock().await.jobs.iter().any(|job|job.id==b));
    assert!(!db.message_delivery("B").unwrap().unwrap().attempted);
    runtime.child.shutdown().await.unwrap();task.abort();let _=task.await;
}

#[tokio::test]
async fn all_provider_hermes_capabilities_do_not_reacquire_the_active_profile_operation() {
    let (_root, provider, runtime, _chat, task) = review_pump_fixture().await;
    let key = runtime_key(&runtime.profile);
    provider
        .inner
        .runtimes
        .lock()
        .await
        .insert(key, runtime.clone());
    let acknowledged = json!({"models":{"currentModelId":"openai:fixture-model","availableModels":[{"modelId":"openai:fixture-model","name":"Fixture"}]}});
    provider
        .inner
        .remember_catalog(&runtime.profile, acknowledged.clone())
        .await;
    let held = runtime.operation.lock().await;
    let result = tokio::time::timeout(
        Duration::from_secs(1),
        provider.orchestration_catalog(runtime.profile.clone(), true),
    )
    .await;
    drop(held);
    runtime.child.shutdown().await.unwrap();
    task.abort();
    let _ = task.await;
    assert_eq!(
        result
            .expect("native discovery must not wait on its own profile operation")
            .unwrap(),
        Some(acknowledged)
    );
}

/// A cached profile catalog is reused only while the profile's configuration
/// is unchanged. Listing then reports it undiscovered; a targeted discovery
/// reads the new catalog from the runtime.
#[tokio::test]
async fn a_changed_hermes_configuration_refreshes_the_cached_catalog() {
    let (root, provider, runtime, _chat, task) = review_pump_fixture().await;
    provider
        .inner
        .runtimes
        .lock()
        .await
        .insert(runtime_key(&runtime.profile), runtime.clone());
    let stale = json!({"sessionId":"before-edit","models":{"currentModelId":"openai:old","availableModels":[{"modelId":"openai:old","name":"Old"}]}});
    provider.inner.remember_catalog(&runtime.profile, stale.clone()).await;
    let listed = provider.orchestration_catalog(runtime.profile.clone(), false).await.unwrap();
    std::fs::write(
        root.path().join("config.yaml"),
        "model: {provider: custom, default: another-model}\n",
    )
    .unwrap();
    let after_edit = provider.orchestration_catalog(runtime.profile.clone(), false).await.unwrap();
    let discovered = provider.orchestration_catalog(runtime.profile.clone(), true).await.unwrap();
    let relisted = provider.orchestration_catalog(runtime.profile.clone(), false).await.unwrap();
    runtime.child.shutdown().await.unwrap();
    task.abort();
    let _ = task.await;
    assert_eq!(listed, Some(stale.clone()), "an unchanged profile reuses its catalog");
    assert_eq!(after_edit, None, "listing never serves a catalog read under the old configuration");
    let discovered = discovered.expect("targeted discovery refreshes the catalog");
    assert_ne!(discovered, stale, "the catalog was read again from the runtime");
    assert_eq!(relisted, Some(discovered));
}

/// A Hermes chat's tool runs inside its turn, which holds the profile
/// operation. Refreshing a stale catalog then must fail fast, not wait on it.
#[tokio::test]
async fn a_stale_catalog_never_waits_on_the_profile_turn() {
    let (root, provider, runtime, _chat, task) = review_pump_fixture().await;
    provider
        .inner
        .runtimes
        .lock()
        .await
        .insert(runtime_key(&runtime.profile), runtime.clone());
    let stale = json!({"models":{"currentModelId":"openai:old","availableModels":[]}});
    provider.inner.remember_catalog(&runtime.profile, stale).await;
    std::fs::write(root.path().join("config.yaml"), "model: {provider: custom, default: edited}\n").unwrap();
    let held = runtime.operation.lock().await;
    let refreshed = tokio::time::timeout(
        Duration::from_secs(2),
        provider.orchestration_catalog(runtime.profile.clone(), true),
    )
    .await;
    drop(held);
    // A token refresh alone keeps the catalog.
    provider.inner.remember_catalog(&runtime.profile, json!({"kept":true})).await;
    std::fs::write(root.path().join("auth.json"), "{}").unwrap();
    let after_refresh = provider.orchestration_catalog(runtime.profile.clone(), false).await.unwrap();
    runtime.child.shutdown().await.unwrap();
    task.abort();
    let _ = task.await;
    let error = refreshed.expect("must not wait on the turn's profile operation").unwrap_err();
    assert!(error.to_string().contains("busy"), "{error}");
    assert_eq!(after_refresh, Some(json!({"kept":true})));
}

#[tokio::test]
async fn a_replaced_hermes_profile_or_installation_never_reuses_its_catalog() {
    let root = tempfile::tempdir().unwrap();
    let installation = root.path().join("hermes");
    std::fs::write(&installation, "#!/bin/sh\n").unwrap();
    let home = root.path().join("profiles/coder");
    std::fs::create_dir_all(&home).unwrap();
    std::fs::write(home.join("config.yaml"), "model: {provider: custom}\n").unwrap();
    let provider = HermesProvider::new(Arc::new(crate::database::init_test_database()));
    let profile = profile::resolve(&installation, root.path(), "coder").unwrap();
    let catalog = json!({"models":{"currentModelId":"openai:old","availableModels":[]}});
    provider.inner.remember_catalog(&profile, catalog.clone()).await;
    assert_eq!(provider.orchestration_catalog(profile.clone(), false).await.unwrap(), Some(catalog.clone()));

    // Same pathname, different profile directory.
    std::fs::rename(&home, root.path().join("profiles/coder-old")).unwrap();
    std::fs::create_dir(&home).unwrap();
    std::fs::write(home.join("config.yaml"), "model: {provider: custom}\n").unwrap();
    let replaced = profile::resolve(&installation, root.path(), "coder").unwrap();
    assert_ne!(replaced.identity, profile.identity);
    assert_eq!(provider.orchestration_catalog(replaced.clone(), false).await.unwrap(), None);

    // Same profile, reinstalled executable.
    provider.inner.remember_catalog(&replaced, catalog.clone()).await;
    std::fs::write(&installation, "#!/bin/sh\n# upgraded\n").unwrap();
    assert_eq!(provider.orchestration_catalog(replaced, false).await.unwrap(), None);
}

#[tokio::test]
async fn listing_a_cold_hermes_profile_starts_no_runtime_or_session() {
    let (_root, provider, runtime, _chat, task) = review_pump_fixture().await;
    let listed = provider
        .orchestration_catalog(runtime.profile.clone(), false)
        .await
        .unwrap();
    let started = provider.inner.runtimes.lock().await.len();
    runtime.child.shutdown().await.unwrap();
    task.abort();
    let _ = task.await;
    assert_eq!(listed, None);
    assert_eq!(started, 0, "listing must not start a Hermes runtime");
}

#[test]
fn a_chat_response_never_becomes_the_profile_default() {
    let chat = json!({
        "sessionId": "s",
        "modes": {"currentModeId": "dont_ask", "availableModes": [{"id": "default"}, {"id": "dont_ask"}]},
        "models": {"currentModelId": "openai:gpt-5", "availableModels": [{"modelId": "openai:gpt-5"}]}
    });
    let catalog = profile_catalog(&chat);
    assert!(catalog.pointer("/modes/currentModeId").is_none());
    // Launch validation still sees the effective, durable model.
    durable_catalog(&catalog).unwrap();
    assert_eq!(catalog["modes"]["availableModes"], chat["modes"]["availableModes"]);
    assert_eq!(catalog["models"]["availableModels"], chat["models"]["availableModels"]);
}

/// Stop leaves a Hermes chat's injected server alone: no `session/load`, so
/// Hermes never adds a second toolset, and the one credential keeps working.
/// Slash commands reach Hermes exactly as typed.
#[tokio::test(flavor = "multi_thread", worker_threads = 2)]
async fn stop_keeps_one_hermes_toolset_and_its_credential() {
    let (root, provider, runtime, old_chat, task) = review_pump_fixture().await;
    // Native authorities are per thread; stay clear of other fixtures' "thread".
    let thread = format!("hermes-stop-{}", Uuid::new_v4());
    provider.inner.chats.lock().await.remove(&ThreadId("thread".into()));
    let registry = crate::mcp::registry::McpRegistry::new();
    let mcp = crate::agent_provider::acp::mcp::ChatMcp::new(
        registry,
        &thread,
        ProviderKind::Hermes,
        Some("workspace".into()),
        Some("default".into()),
        mcp_server_name(&thread),
        Some(runtime.credentials.key(&thread)),
        vec![],
        false,
    );
    let servers = mcp.servers(crate::agent_provider::acp::mcp::Transport::Http).await;
    mcp.session.bind_session("review-session");
    let mut binding = old_chat.binding.lock().await.clone();
    binding.thread_id = thread.clone();
    let chat = Arc::new(Chat {
        binding: Mutex::new(binding),
        runtime: runtime.clone(),
        mcp_servers: servers.clone(),
        mcp: Some(mcp),
        state: Mutex::new(ChatState::default()),
        finished: Notify::new(),
    });
    provider.inner.chats.lock().await.insert(ThreadId(thread.clone()), chat.clone());
    runtime.routes.lock().await.insert("review-session".into(), Arc::downgrade(&chat));
    let mut rx = provider.inner.events.subscribe();
    runtime.queue.lock().await.running = true;
    provider.send_turn(turn(&thread, "review-hold")).await.unwrap();
    let inner = provider.inner.clone();
    let r = runtime.clone();
    let pump = tokio::spawn(async move { inner.pump(r).await });
    tokio::time::timeout(Duration::from_secs(3), async {
        loop {
            if matches!(rx.recv().await.unwrap(), ProviderRuntimeEvent::RequestOpened { .. }) {
                break;
            }
        }
    })
    .await
    .unwrap();
    // Stop twice through the authority path the Stop command uses.
    for _ in 0..2 {
        crate::delegation::authority::NativeAuthority::user_activity_thread(&thread, true);
        provider.interrupt_turn(ThreadId(thread.clone()), None).await.unwrap();
    }
    tokio::time::timeout(Duration::from_secs(3), pump).await.unwrap().unwrap();
    runtime.queue.lock().await.running = true;
    provider.send_turn(turn(&thread, "/title Release notes")).await.unwrap();
    tokio::time::timeout(Duration::from_secs(3), provider.inner.clone().pump(runtime.clone()))
        .await
        .unwrap();
    let listed = reqwest::Client::builder()
        .no_proxy()
        .build()
        .unwrap()
        .post(servers[0]["url"].as_str().unwrap())
        .header("authorization", servers[0]["headers"][0]["value"].as_str().unwrap())
        .json(&json!({"jsonrpc":"2.0","id":1,"method":"tools/list"}))
        .send()
        .await
        .unwrap()
        .status();
    let wire: Vec<Value> = std::fs::read_to_string(root.path().join("peer-wire.jsonl"))
        .unwrap()
        .lines()
        .map(|line| serde_json::from_str(line).unwrap())
        .filter(|entry: &Value| entry["direction"] == "in")
        .map(|entry| entry["message"].clone())
        .collect();
    runtime.child.shutdown().await.unwrap();
    task.abort();
    let _ = task.await;
    assert!(
        !wire.iter().any(|m| m["method"] == "session/load"),
        "Stop must not reload Hermes MCP servers: {wire:?}"
    );
    let prompts: Vec<_> = wire
        .iter()
        .filter(|m| m["method"] == "session/prompt")
        .map(|m| m["params"]["prompt"][0]["text"].clone())
        .collect();
    assert_eq!(prompts.last(), Some(&json!("/title Release notes")), "{prompts:?}");
    assert_eq!(listed, reqwest::StatusCode::OK, "the one credential still works after Stop");
}

#[tokio::test]
async fn ask_turn_defers_gateway_mode_changes_until_it_ends() {
    let session = crate::mcp::thread_gateway::GatewaySession::new(
        "thread", crate::agent_provider::ProviderKind::Hermes, None, Some("plan".into()),
    );
    let state = Mutex::new(ChatState { ask_restore_mode: Some(Some("agent".into())), ..Default::default() });
    set_gateway_mode(&state, &session, Some("full".into())).await;
    assert_eq!(session.mode().as_deref(), Some("plan"), "an Ask turn keeps Codemux tools read-only");
    assert_eq!(state.lock().await.ask_restore_mode, Some(Some("full".into())));

    state.lock().await.ask_restore_mode = None;
    set_gateway_mode(&state, &session, Some("agent".into())).await;
    assert_eq!(session.mode().as_deref(), Some("agent"));
}
