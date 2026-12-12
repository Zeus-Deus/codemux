//! Share the SDK runtime, never the Claude CLI or its prompt and approvals.
//! Only a local workspace with the same cwd and process environment can join.
//! Pane and workspace display metadata travel with each query.
//! Old helpers, remote runtimes and managed attempts retain a private process.

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::{Arc, Mutex, Weak};

use serde_json::{json, Value};
use tokio::sync::{broadcast, mpsc, watch};

use crate::agent_provider::StartSessionInput;
use crate::json_rpc_child::{ChildMessage, IncomingRequest, JsonRpcChild, Notification, RpcError};

use super::{METHOD_STOP_SESSION, STOP_RPC_TIMEOUT};

// Bound the impact of a helper failure. Never recycle a thread id within
// the same process, even after stop: late SDK callbacks cannot acquire the
// authority of a new session. This also bounds the retired-id set.
const MAX_SESSIONS: usize = 6;

#[derive(PartialEq)]
pub(super) struct Scope {
    cwd: PathBuf,
    env: HashMap<String, String>,
}

impl Scope {
    pub(super) fn local(input: &StartSessionInput) -> Option<(Self, String)> {
        let workspace = input.workspace_id.as_deref()?;
        let mut env = input.env.clone()?;
        if workspace.is_empty()
            || input.remote.is_some()
            || env.get("CODEMUX_WORKSPACE_ID")? != workspace
        {
            return None;
        }
        let pane = env.remove("CODEMUX_PANE_ID").filter(|id| !id.is_empty())?;
        // A first turn can auto-name its workspace. Each CLI receives its
        // own current text. Preserve key presence so a missing value cannot
        // inherit an override from another query's parent process.
        for key in ["CODEMUX_WORKSPACE_NAME", "CODEMUX_AGENT_CONTEXT"] {
            if let Some(value) = env.get_mut(key) {
                value.clear();
            }
        }
        Some((
            Self {
                cwd: input.cwd.clone(),
                env,
            },
            pane,
        ))
    }
}

/// Provider-local. Entries do not keep processes, accounts or workspaces alive.
#[derive(Debug, Default, Clone)]
pub(in crate::agent_provider::claude) struct Helpers(Arc<Mutex<Vec<Weak<Helper>>>>);

struct Helper {
    scope: Scope,
    child: Arc<JsonRpcChild>,
    routes: Mutex<HashMap<String, Option<Route>>>,
    router_done: watch::Receiver<()>,
}

#[derive(Clone)]
struct Route {
    notifications: broadcast::Sender<Notification>,
    incoming: mpsc::Sender<IncomingRequest>,
}

pub(super) struct Connection {
    pub lease: Lease,
    pub notifications: broadcast::Receiver<Notification>,
    pub incoming: mpsc::Receiver<IncomingRequest>,
}

pub(super) struct Lease {
    helper: Arc<Helper>,
    thread: String,
}

impl Helpers {
    pub(super) fn join(&self, scope: &Scope, thread: &str) -> Option<Connection> {
        let mut helpers = self.0.lock().unwrap();
        helpers.retain(|entry| entry.strong_count() > 0);
        helpers.iter().filter_map(Weak::upgrade).find_map(|helper| {
            if helper.scope != *scope
                || !helper.child.is_alive()
                || helper.router_done.has_changed().is_err()
            {
                return None;
            }
            let mut routes = helper.routes.lock().unwrap();
            if routes.len() >= MAX_SESSIONS
                || routes.contains_key(thread)
                || routes.values().all(Option::is_none)
            {
                return None;
            }
            Some(helper.attach(&mut routes, thread))
        })
    }

    /// The first chat has received a routed-sessions acknowledgement. Install
    /// the router before publishing the helper or admitting any user turn.
    pub(super) fn publish(
        &self,
        scope: Scope,
        thread: &str,
        child: Arc<JsonRpcChild>,
    ) -> Option<Connection> {
        let mut messages = child.ordered_messages()?;
        let mut reader_done = child.disconnect_signal();
        let (router_lifetime, router_done) = watch::channel(());
        let helper = Arc::new(Helper {
            scope,
            child,
            routes: Mutex::new(HashMap::new()),
            router_done,
        });
        let connection = helper.attach(&mut helper.routes.lock().unwrap(), thread);
        let weak = Arc::downgrade(&helper);
        self.0.lock().unwrap().push(weak.clone());
        tokio::spawn(async move {
            // EOF can race a result still waiting here. Close admission,
            // then drain the queue before signaling the individual chats.
            let _lifetime = router_lifetime;
            loop {
                tokio::select! {
                    _ = reader_done.changed(), if !messages.is_closed() => messages.close(),
                    next = messages.recv() => {
                        let (Some(helper), Some(message)) = (weak.upgrade(), next) else { break };
                        helper.dispatch(message).await;
                    }
                }
            }
        });
        Some(connection)
    }
}

impl Helper {
    fn attach(
        self: &Arc<Self>,
        routes: &mut HashMap<String, Option<Route>>,
        thread: &str,
    ) -> Connection {
        let (notes, notifications) = broadcast::channel(512);
        let (requests, incoming) = mpsc::channel(256);
        routes.insert(
            thread.into(),
            Some(Route {
                notifications: notes,
                incoming: requests,
            }),
        );
        Connection {
            lease: Lease {
                helper: self.clone(),
                thread: thread.into(),
            },
            notifications,
            incoming,
        }
    }

    fn route(&self, params: &Value) -> Option<Route> {
        let thread = params.get("threadId")?.as_str()?;
        self.routes.lock().unwrap().get(thread)?.clone()
    }

    async fn dispatch(&self, message: ChildMessage) {
        match message {
            ChildMessage::Notification(note) => {
                // The host publishes Ready on the start acknowledgement.
                // A joined route also sees the CLI's earlier startup notice.
                // Replaying it could put an already running turn back at Ready.
                if note.method == "session-configured" {
                    return;
                }
                if let Some(route) = self.route(&note.params) {
                    let _ = route.notifications.send(note);
                }
            }
            ChildMessage::Request(request) => {
                // Refuse stale, unscoped and overloaded callbacks. Never
                // block unrelated chats waiting for a full per-chat queue.
                let rejected = match self.route(&request.params) {
                    Some(route) => match route.incoming.try_send(request) {
                        Ok(()) => return,
                        Err(err) => err.into_inner(),
                    },
                    None => request,
                };
                let _ = self
                    .child
                    .respond(
                        rejected.id,
                        Err(RpcError {
                            code: -32602,
                            message: "Claude chat unavailable for tool call".into(),
                            data: None,
                        }),
                    )
                    .await;
            }
        }
    }
}

impl Lease {
    pub(super) fn child(&self) -> Arc<JsonRpcChild> {
        self.helper.child.clone()
    }

    pub(super) fn disconnect_signal(&self) -> watch::Receiver<()> {
        self.helper.router_done.clone()
    }

    /// Only the last chat owns process teardown. A concurrent join either
    /// gets its own route first or sees the retired helper and starts fresh.
    pub(super) fn detach(&self) -> Option<bool> {
        let mut routes = self.helper.routes.lock().unwrap();
        routes.get_mut(&self.thread)?.take()?;
        Some(routes.values().all(Option::is_none))
    }
}

impl Drop for Lease {
    fn drop(&mut self) {
        // Cancellation or a failed start-session can leave a newly launched
        // CLI in an otherwise healthy helper. Normal shutdown already detached.
        let Some(last) = self.detach() else { return };
        let Ok(runtime) = tokio::runtime::Handle::try_current() else {
            return;
        };
        let child = self.child();
        let thread = self.thread.clone();
        runtime.spawn(async move {
            if last {
                let _ = child.shutdown().await;
            } else {
                let _ = child
                    .request_with_timeout(
                        METHOD_STOP_SESSION,
                        json!({ "threadId": thread }),
                        STOP_RPC_TIMEOUT,
                    )
                    .await;
            }
        });
    }
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;
    use crate::agent_provider::types::RemoteSpawnTarget;
    use crate::json_rpc_child::{RpcChildError, SpawnConfig};
    use std::time::Duration;

    fn start_input() -> StartSessionInput {
        let mut input: StartSessionInput = serde_json::from_value(json!({
            "thread_id": "first", "cwd": "/repo", "additional_directories": [],
            "env": {"CODEMUX_WORKSPACE_ID":"work", "CODEMUX_PANE_ID":"one"}
        }))
        .unwrap();
        input.workspace_id = Some("work".into());
        input
    }

    fn scope() -> Scope {
        Scope::local(&start_input()).unwrap().0
    }

    #[test]
    fn only_pane_and_workspace_display_text_can_vary_within_a_local_scope() {
        let mut input = start_input();
        input
            .env
            .as_mut()
            .unwrap()
            .insert("CODEMUX_PANE_ID".into(), "two".into());
        let (key, pane) = Scope::local(&input).unwrap();
        assert_eq!(pane, "two");
        assert!(key == scope());
        input.cwd.push("other");
        assert!(Scope::local(&input).unwrap().0 != key);
        input = start_input();
        input
            .env
            .as_mut()
            .unwrap()
            .insert("CLAUDE_CONFIG_DIR".into(), "other".into());
        assert!(Scope::local(&input).unwrap().0 != key);
        input.workspace_id = Some("another".into());
        assert!(Scope::local(&input).is_none());
        input = start_input();
        input.remote = Some(RemoteSpawnTarget {
            host_id: 1,
            host_name: "test".into(),
            ssh_target: "test".into(),
        });
        assert!(Scope::local(&input).is_none());
        input = start_input();
        input.workspace_id = None;
        assert!(Scope::local(&input).is_none());
    }

    #[test]
    fn workspace_rename_keeps_scope_but_missing_context_does_not_inherit() {
        let mut input = start_input();
        let rename = |input: &mut StartSessionInput, name: &str| {
            let env = input.env.as_mut().unwrap();
            env.insert("CODEMUX_WORKSPACE_NAME".into(), name.into());
            env.insert("CODEMUX_AGENT_CONTEXT".into(), format!("Workspace {name}"));
        };
        rename(&mut input, "untitled");
        let (key, _) = Scope::local(&input).unwrap();
        rename(&mut input, "renamed");
        assert!(Scope::local(&input).unwrap().0 == key);
        input.env.as_mut().unwrap().remove("CODEMUX_AGENT_CONTEXT");
        assert!(Scope::local(&input).unwrap().0 != key);
        assert!(scope() != key);
    }

    // Echo a host request as an SDK callback and the host's reply back as
    // its result. Exercises the real stdout reader, route and request ids.
    async fn echo_child() -> Arc<JsonRpcChild> {
        Arc::new(
            JsonRpcChild::spawn(SpawnConfig {
                program: "/bin/cat".into(),
                args: vec![],
                env: HashMap::new(),
                cwd: None,
                default_timeout: Duration::from_secs(3),
            })
            .await
            .unwrap(),
        )
    }

    #[tokio::test]
    async fn closed_output_is_detected_even_when_the_child_outlives_stdout() {
        let child = JsonRpcChild::spawn(SpawnConfig {
            program: "/bin/sh".into(),
            args: vec!["-c".into(), "exec 1>&-; read -r line".into()],
            env: HashMap::new(),
            cwd: None,
            default_timeout: Duration::from_secs(3),
        })
        .await
        .unwrap();
        tokio::time::timeout(Duration::from_secs(2), child.disconnect_signal().changed())
            .await
            .unwrap()
            .expect_err("the reader closes its signal");
        assert!(!child.is_alive());
        child.shutdown().await.unwrap();
    }

    #[tokio::test]
    async fn callbacks_are_scoped_and_closed_chats_cannot_be_rebound() {
        let helpers = Helpers::default();
        let child = echo_child().await;
        let mut a = helpers.publish(scope(), "a", child.clone()).unwrap();
        let mut b = helpers.join(&scope(), "b").unwrap();
        assert!(Arc::ptr_eq(&a.lease.child(), &b.lease.child()));
        let mut other = scope();
        other.cwd.push("elsewhere");
        assert!(helpers.join(&other, "c").is_none());
        child
            .notify("session-configured", json!({"threadId":"b"}))
            .await
            .unwrap();
        child
            .notify(
                "sdk-message",
                json!({"threadId":"a","message":{"threadId":"b"}}),
            )
            .await
            .unwrap();
        child
            .notify("sdk-message", json!({"threadId":"b"}))
            .await
            .unwrap();
        for (connection, thread) in [(&mut a, "a"), (&mut b, "b")] {
            let note =
                tokio::time::timeout(Duration::from_secs(3), connection.notifications.recv())
                    .await
                    .unwrap()
                    .unwrap();
            assert_eq!(note.method, "sdk-message");
            assert_eq!(note.params["threadId"], thread);
        }
        let call = child.request(
            "mcp-tool-call",
            json!({
                "threadId":"b","arguments":{"threadId":"a"}
            }),
        );
        let receive = async {
            let request = tokio::time::timeout(Duration::from_secs(3), b.incoming.recv())
                .await
                .unwrap()
                .unwrap();
            assert_eq!(request.params["arguments"]["threadId"], "a");
            child.respond(request.id, Ok(json!("b"))).await.unwrap();
        };
        let (response, ()) = tokio::join!(call, receive);
        assert_eq!(response.unwrap(), "b");
        assert!(a.incoming.try_recv().is_err());
        assert_eq!(a.lease.detach(), Some(false));
        assert_eq!(a.lease.detach(), None);
        assert!(helpers.join(&scope(), "a").is_none());
        for invalid in [
            json!({"threadId":"a"}),
            json!({"arguments":{"threadId":"b"}}),
        ] {
            let error = child.request("mcp-tool-call", invalid).await.unwrap_err();
            assert!(matches!(
                error,
                RpcChildError::RpcError(RpcError { code: -32602, .. })
            ));
        }
        assert!(child.is_alive());
        assert_eq!(b.lease.detach(), Some(true));
        assert!(helpers.join(&scope(), "c").is_none());
        child.shutdown().await.unwrap();
        // Subscribing after the process was reaped must not hang.
        tokio::time::timeout(Duration::from_secs(1), child.disconnect_signal().changed())
            .await
            .unwrap()
            .expect_err("the reader closes its signal");
    }

    #[tokio::test]
    async fn cancelled_start_stops_its_own_query_and_lifetime_capacity_is_bounded() {
        let helpers = Helpers::default();
        let child = echo_child().await;
        let first = helpers.publish(scope(), "first", child.clone()).unwrap();
        for index in 1..MAX_SESSIONS {
            let next = helpers.join(&scope(), &index.to_string()).unwrap();
            drop(next);
        }
        assert!(helpers.join(&scope(), "extra").is_none());
        assert!(child.is_alive());
        drop(first);
        tokio::time::timeout(Duration::from_secs(4), child.disconnect_signal().changed())
            .await
            .unwrap()
            .expect_err("the reader closes its signal");
        assert!(!child.is_alive());
    }
}
