use crate::agent_provider::{ProviderRuntimeEvent, ThreadId};
use serde::Serialize;
use std::sync::atomic::{AtomicBool, Ordering};
use tauri::{AppHandle, Emitter, Runtime};

pub const PLUGIN_AGENT_EVENT: &str = "plugin_agent_event";

static TAP_ON: AtomicBool = AtomicBool::new(false);

pub fn set_enabled(on: bool) {
    TAP_ON.store(on, Ordering::Relaxed);
}

pub fn enabled() -> bool {
    TAP_ON.load(Ordering::Relaxed)
}

#[derive(Serialize)]
pub struct PluginAgentEventPayload<'a> {
    pub thread_id: &'a str,
    pub event: &'a ProviderRuntimeEvent,
}

pub fn payload<'a>(
    thread_id: Option<&'a ThreadId>,
    event: &'a ProviderRuntimeEvent,
) -> Option<PluginAgentEventPayload<'a>> {
    if !enabled() {
        return None;
    }
    Some(PluginAgentEventPayload {
        thread_id: thread_id.map(|t| t.0.as_str()).unwrap_or(""),
        event,
    })
}

pub fn emit<R: Runtime>(app: &AppHandle<R>, event: &ProviderRuntimeEvent) {
    if !enabled() {
        return;
    }
    let thread_id = crate::commands::agent_chat::thread_id_for_event(event);
    if let Some(payload) = payload(thread_id.as_ref(), event) {
        if let Err(error) = app.emit_to("main", PLUGIN_AGENT_EVENT, &payload) {
            eprintln!("[codemux::plugins] failed to emit {PLUGIN_AGENT_EVENT}: {error}");
        }
    }
}
