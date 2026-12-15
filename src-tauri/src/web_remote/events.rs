use std::collections::HashMap;
use std::sync::{Arc, Mutex};

use axum::extract::ws::Message;
use serde_json::{json, Value};
use tauri::{AppHandle, Listener, Runtime};

use super::server::OutboundTx;

struct EventEntry {
    handler_id: tauri::EventId,
    subscribers: HashMap<u64, OutboundTx>,
}

#[derive(Clone, Default)]
pub struct EventHub {
    inner: Arc<Mutex<HashMap<String, EventEntry>>>,
}

impl EventHub {
    pub fn subscribe<R: Runtime>(&self, app: &AppHandle<R>, conn_id: u64, event: &str, out: OutboundTx) {
        // The name comes straight off the wire, and Tauri panics on a name
        // it would refuse — here, with the hub lock held, which would
        // poison the hub for every connection.
        if !is_listenable_event(event) {
            return;
        }
        if !matches!(event,"plugins_platform_changed"|"plugins_platform_catalogue_changed")
            && (event.starts_with("plugins_")
            || event.starts_with("plugin_")
            || event.starts_with("plugin-"))
        {
            return;
        }
        let mut map = lock(&self.inner);
        let entry = map.entry(event.to_string()).or_insert_with(|| {
            let inner = self.inner.clone();
            let event_name = event.to_string();
            let handler_id = app.listen_any(event.to_string(), move |ev| {
                fan_out(&inner, &event_name, ev.payload());
            });
            EventEntry {
                handler_id,
                subscribers: HashMap::new(),
            }
        });
        entry.subscribers.insert(conn_id, out);
    }

    pub fn unsubscribe<R: Runtime>(&self, app: &AppHandle<R>, conn_id: u64, event: &str) {
        let mut map = lock(&self.inner);
        if let Some(entry) = map.get_mut(event) {
            entry.subscribers.remove(&conn_id);
            if entry.subscribers.is_empty() {
                app.unlisten(entry.handler_id);
                map.remove(event);
            }
        }
    }

    pub fn remove_conn<R: Runtime>(&self, app: &AppHandle<R>, conn_id: u64) {
        let mut map = lock(&self.inner);
        let mut emptied = Vec::new();
        for (name, entry) in map.iter_mut() {
            if entry.subscribers.remove(&conn_id).is_some() && entry.subscribers.is_empty() {
                app.unlisten(entry.handler_id);
                emptied.push(name.clone());
            }
        }
        for name in emptied {
            map.remove(&name);
        }
    }

    #[cfg(test)]
    pub fn subscriber_count(&self, event: &str) -> usize {
        self.inner
            .lock()
            .unwrap()
            .get(event)
            .map(|e| e.subscribers.len())
            .unwrap_or(0)
    }
}

const MAX_EVENT_NAME_LEN: usize = 128;

/// Whether `event` is a name Tauri accepts (alphanumerics, `-`, `/`, `:`,
/// `_`), non-empty and of a sane length.
fn is_listenable_event(event: &str) -> bool {
    !event.is_empty()
        && event.len() <= MAX_EVENT_NAME_LEN
        && event
            .chars()
            .all(|c| c.is_alphanumeric() || matches!(c, '-' | '/' | ':' | '_'))
}

/// The hub's map, even after a panic elsewhere poisoned its lock: the map
/// is only ever changed by whole inserts and removals, so it stays coherent,
/// and one bad frame must not take remote events down for everyone. This
/// runs inside Tauri's emit loop, where a panic would poison Tauri's own
/// listener table.
fn lock(
    inner: &Mutex<HashMap<String, EventEntry>>,
) -> std::sync::MutexGuard<'_, HashMap<String, EventEntry>> {
    inner.lock().unwrap_or_else(std::sync::PoisonError::into_inner)
}

fn fan_out(inner: &Arc<Mutex<HashMap<String, EventEntry>>>, event: &str, payload: &str) {
    let mut data: Value = serde_json::from_str(payload).unwrap_or(Value::Null);
    if event == crate::mcp::registry::MCP_STATUS_CHANGED_EVENT {
        if super::dispatch::plugin_mcp_row(&data) {
            return;
        }
        super::dispatch::redact_remote_mcp_row(&mut data);
    }
    let frame = json!({ "t": "event", "event": event, "payload": data }).to_string();
    let map = lock(inner);
    if let Some(entry) = map.get(event) {
        for out in entry.subscribers.values() {
            let _ = out.send(Message::Text(frame.clone()));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn fan_out_delivers_event_frame_to_all_subscribers() {
        let inner: Arc<Mutex<HashMap<String, EventEntry>>> = Arc::new(Mutex::new(HashMap::new()));
        let (tx1, mut rx1) = crate::web_remote::server::test_outbound();
        let (tx2, mut rx2) = crate::web_remote::server::test_outbound();
        {
            let mut map = inner.lock().unwrap();
            let mut subs = HashMap::new();
            subs.insert(1u64, tx1);
            subs.insert(2u64, tx2);
            map.insert(
                "app-state".to_string(),
                EventEntry {
                    handler_id: 0,
                    subscribers: subs,
                },
            );
        }

        fan_out(&inner, "app-state", "{\"count\":3}");

        for rx in [&mut rx1, &mut rx2] {
            match rx.try_recv().expect("frame delivered") {
                Message::Text(s) => {
                    let v: Value = serde_json::from_str(&s).unwrap();
                    assert_eq!(v["t"], json!("event"));
                    assert_eq!(v["event"], json!("app-state"));
                    assert_eq!(v["payload"], json!({ "count": 3 }));
                }
                other => panic!("expected text, got {other:?}"),
            }
        }
    }

    #[test]
    fn a_name_tauri_would_refuse_is_ignored_not_panicked_on() {
        let app = tauri::test::mock_app();
        let hub = EventHub::default();
        for bad in ["a b", "", "x\u{0}", "a.b", "evt\n", &"a".repeat(MAX_EVENT_NAME_LEN + 1)] {
            let (out, _rx) = crate::web_remote::server::test_outbound();
            hub.subscribe(app.handle(), 1, bad, out);
            assert_eq!(hub.subscriber_count(bad), 0, "{bad:?} must not register");
        }

        let (out, _rx) = crate::web_remote::server::test_outbound();
        hub.subscribe(app.handle(), 1, "app-state-changed", out);
        assert_eq!(hub.subscriber_count("app-state-changed"), 1);
        hub.remove_conn(app.handle(), 1);
        assert_eq!(hub.subscriber_count("app-state-changed"), 0);
    }

    #[test]
    fn fan_out_still_delivers_after_the_hub_lock_is_poisoned() {
        let (tx, mut rx) = crate::web_remote::server::test_outbound();
        let inner: Arc<Mutex<HashMap<String, EventEntry>>> = Arc::new(Mutex::new(HashMap::from([(
            "app-state".to_string(),
            EventEntry { handler_id: 0, subscribers: HashMap::from([(1u64, tx)]) },
        )])));
        let poisoner = inner.clone();
        let _ = std::thread::spawn(move || {
            let _guard = poisoner.lock().unwrap();
            panic!("poison the hub lock");
        })
        .join();
        assert!(inner.is_poisoned());

        fan_out(&inner, "app-state", "{}");
        assert!(matches!(rx.try_recv(), Ok(Message::Text(_))), "the subscriber still gets the event");
    }

    #[test]
    fn fan_out_unknown_event_is_a_noop() {
        let inner: Arc<Mutex<HashMap<String, EventEntry>>> = Arc::new(Mutex::new(HashMap::new()));
        fan_out(&inner, "nobody-home", "{}");
    }
}

#[cfg(test)]
mod plugins_boundary_tests {
    use super::*;
    #[test]
    fn plugin_mcp_status_is_not_forwarded() {
        let (out, mut frames) = crate::web_remote::server::test_outbound();
        let inner = Arc::new(Mutex::new(HashMap::from([(
            "mcp-status-changed".into(),
            EventEntry {
                handler_id: 0,
                subscribers: HashMap::from([(1, out)]),
            },
        )])));
        fan_out(
            &inner,
            "mcp-status-changed",
            r#"{"id":"plugin:demo:private"}"#,
        );
        assert!(frames.try_recv().is_err());
        fan_out(&inner, "mcp-status-changed", r#"{"id":"user"}"#);
        assert!(frames.try_recv().is_ok());
        fan_out(
            &inner,
            "mcp-status-changed",
            r#"{"id":"repo","status":{"kind":"needsApproval","fingerprint":"fp","summary":"node x.js --token sk-1"}}"#,
        );
        let Ok(Message::Text(frame)) = frames.try_recv() else {
            panic!("expected a text frame");
        };
        assert_eq!(
            serde_json::from_str::<Value>(&frame).unwrap()["payload"],
            json!({"id":"repo","status":{"kind":"needsApproval"}})
        );
    }
    #[test]
    fn plugin_streams_never_register_remote_subscribers() {
        let app = tauri::test::mock_app();
        let hub = EventHub::default();
        let (out, _) = crate::web_remote::server::test_outbound();
        for name in [
            "plugins_changed",
            "plugin_agent_event",
            "plugin_future",
            "plugin-mcp-activity",
        ] {
            hub.subscribe(app.handle(), 1, name, out.clone());
            assert_eq!(hub.subscriber_count(name), 0);
        }
    }

    #[test]
    fn platform_contribution_signals_are_available_without_legacy_plugin_streams() {
        let app=tauri::test::mock_app();let hub=EventHub::default();
        let (out,_)=crate::web_remote::server::test_outbound();
        for event in ["plugins_platform_changed","plugins_platform_catalogue_changed"] {
            hub.subscribe(app.handle(),1,event,out.clone());assert_eq!(hub.subscriber_count(event),1);
        }
        hub.subscribe(app.handle(),1,"plugin_agent_event",out);assert_eq!(hub.subscriber_count("plugin_agent_event"),0);
    }
}
