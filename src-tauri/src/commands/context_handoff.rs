//! Continue a saved chat after a terminal context overflow. The delivery
//! journal owns the retry's native write boundary and the transcript keeps
//! the original user message identity.
use tauri::{AppHandle, Manager, Runtime};

use crate::agent_control::delivery::{DeliveryPayload, SendContext};
use crate::agent_provider::{
    events::CONTEXT_EXHAUSTED_SUBTYPE, types::MessageDelivery, ProviderKind, ProviderRuntimeEvent,
    ThreadId, TurnId, TurnStatus,
};
use crate::database::{context_handoff::Handoff, provider_switch::history_ref, DatabaseStore};

use super::agent_chat::{self, AgentChatEventPayload, ChatImageRef, TurnOrigin};

const SETTING: &str = "agents.continue_when_context_full";
const HANDOFF_BUDGET: usize = 12_000;
pub(super) const FAILED_SUBTYPE: &str = "context_handoff_failed";

#[derive(Clone)]
pub(crate) struct Retry {
    pub failed_turn: String,
    pub original_message_id: String,
}

pub(super) fn record(db: &DatabaseStore, event: &ProviderRuntimeEvent) -> Result<bool, String> {
    let ProviderRuntimeEvent::TurnCompleted {
        thread_id,
        turn_id,
        status: TurnStatus::Error { subtype, .. },
        ..
    } = event
    else {
        return Ok(false);
    };
    if subtype != CONTEXT_EXHAUSTED_SUBTYPE
        || turn_id.0.is_empty()
        || db.get_setting(SETTING).as_deref() == Some("false")
        || super::queued_turns::exiting()
    {
        return Ok(false);
    }
    db.record_context_handoff(&thread_id.0, &turn_id.0, super::queued_turns::epoch())
}

pub(super) fn spawn<R: Runtime>(app: AppHandle<R>, thread: String, turn: String) {
    tauri::async_runtime::spawn(async move {
        if let Some(handoff) = app
            .state::<DatabaseStore>()
            .context_handoff(&thread, &turn)
            .ok()
            .flatten()
        {
            run(&app, handoff, false).await;
        }
    });
}

pub(super) async fn recover<R: Runtime>(app: &AppHandle<R>) {
    let pending = app
        .state::<DatabaseStore>()
        .pending_context_handoffs(super::queued_turns::epoch());
    match pending {
        Ok(pending) => {
            for handoff in pending {
                run(app, handoff, true).await;
            }
        }
        Err(error) => log::error!("Could not recover context handoffs: {error}"),
    }
}

async fn run<R: Runtime>(app: &AppHandle<R>, handoff: Handoff, recovering: bool) {
    // A provider can report failure before send_turn has bound its receipt
    // and saved the user envelope. Wait for that writer before reading them.
    let dispatch = agent_chat::fork_dispatch_guard(app, &handoff.thread_id).await;
    drop(dispatch);
    let db = app.state::<DatabaseStore>();
    if super::queued_turns::exiting() {
        return;
    }
    let result = retry(app, &db, &handoff, recovering).await;
    if super::queued_turns::exiting() {
        return;
    }
    let prepared = db
        .context_handoff(&handoff.thread_id, &handoff.failed_turn)
        .ok()
        .flatten()
        .is_some_and(|row| row.phase == "prepared");
    if let Err(error) = db.finish_context_handoff(&handoff) {
        log::error!("Could not settle context handoff: {error}");
    }
    if let Err(error) = result {
        log::debug!("Context handoff for {}: {error}", handoff.thread_id);
        if prepared {
            agent_chat::forward_event(
                app,
                ProviderRuntimeEvent::TurnCompleted {
                    thread_id: ThreadId(handoff.thread_id),
                    turn_id: TurnId(handoff.failed_turn),
                    status: TurnStatus::Error {
                        subtype: FAILED_SUBTYPE.into(),
                        message: "The prompt is saved. Start fresh with summary to continue."
                            .into(),
                    },
                    usage: None,
                },
            );
        }
    }
}

async fn restore_prompt_envelope<R: Runtime>(
    app: &AppHandle<R>,
    db: &DatabaseStore,
    handoff: &Handoff,
) -> Result<(), String> {
    let _dispatch = agent_chat::fork_dispatch_guard(app, &handoff.thread_id).await;
    db.verify_delivery_generation(&handoff.thread_id, handoff.generation)?;
    let Some(id) = db.unwritten_context_prompt(&handoff.thread_id, &handoff.failed_turn)? else {
        return Ok(());
    };
    let Some(delivery) = db.message_delivery_for_message(&handoff.thread_id, &id)? else {
        return Ok(());
    };
    if delivery.generation != handoff.generation {
        return Ok(());
    }
    let payload: DeliveryPayload =
        serde_json::from_value(delivery.dispatch_payload.unwrap_or(delivery.payload))
            .map_err(|error| error.to_string())?;
    if payload.origin != TurnOrigin::User
        || super::provider_switch::slug(payload.provider) != handoff.provider
    {
        return Ok(());
    }
    let mut provenance = payload.provenance;
    provenance.message_id = Some(id);
    provenance.delivery_id = Some(delivery.id);
    agent_chat::persist_recovered_context_prompt(
        app,
        db,
        &payload.input,
        &TurnId(handoff.failed_turn.clone()),
        &provenance,
    );
    Ok(())
}

async fn retry<R: Runtime>(
    app: &AppHandle<R>,
    db: &DatabaseStore,
    handoff: &Handoff,
    recovering: bool,
) -> Result<(), String> {
    if super::queued_turns::exiting() {
        return Ok(());
    }
    db.verify_delivery_generation(&handoff.thread_id, handoff.generation)?;
    if recovering
        && db
            .context_retry_prompt(&handoff.thread_id, &handoff.failed_turn)?
            .is_none()
    {
        restore_prompt_envelope(app, db, handoff).await?;
    }
    if db.get_setting(SETTING).as_deref() == Some("false") {
        return Ok(());
    }
    let Some((_, message_id, envelope)) =
        db.context_retry_prompt(&handoff.thread_id, &handoff.failed_turn)?
    else {
        return Ok(());
    };
    let Some(original) = db.message_delivery_for_message(&handoff.thread_id, &message_id)? else {
        return Ok(());
    };
    if original.generation != handoff.generation {
        return Ok(());
    }
    // A late overflow from the replacement turn can arrive ahead of its receipt.
    // Recheck the retry identity after the receipt and prompt envelope settle.
    if db.context_retry_is_turn(&handoff.thread_id, &handoff.failed_turn)? {
        return Ok(());
    }
    let payload: DeliveryPayload =
        serde_json::from_value(original.dispatch_payload.unwrap_or(original.payload))
            .map_err(|error| error.to_string())?;
    if payload.origin != TurnOrigin::User
        || super::provider_switch::slug(payload.provider) != handoff.provider
    {
        return Ok(());
    }
    let mut input = payload.input;
    if crate::agent_provider::slash_commands::leading_command(&input.text).is_some() {
        return Ok(());
    }
    let envelope: serde_json::Value =
        serde_json::from_str(&envelope).map_err(|error| error.to_string())?;
    input.images = envelope
        .get("images")
        .cloned()
        .map(serde_json::from_value::<Vec<ChatImageRef>>)
        .transpose()
        .map_err(|error| error.to_string())?
        .unwrap_or_default();
    input.client_nonce = Some(handoff.retry_nonce.clone());
    input.delivery = MessageDelivery::Queue;
    let mut context = SendContext::new(TurnOrigin::User);
    context.provenance = payload.provenance;
    context.provenance.message_id = Some(handoff.retry_nonce.clone());
    context.generation = Some(handoff.generation);
    context.release_queue = false;
    context.context_retry = Some(Retry {
        failed_turn: handoff.failed_turn.clone(),
        original_message_id: message_id,
    });

    if let Some(delivery) =
        db.message_delivery_for_message(&handoff.thread_id, &handoff.retry_nonce)?
    {
        if delivery.state == "accepted" {
            return Ok(());
        }
        if delivery.attempted {
            return Err("The provider may have received the retry before Codemux closed.".into());
        }
        if !recovering
            || !db
                .claim_recovered_context_retry(&handoff.retry_nonce, super::queued_turns::epoch())?
        {
            return Err("The retry's delivery is already claimed.".into());
        }
        context.delivery_id = Some(delivery.id);
        context.claimed = true;
    }
    agent_chat::send_turn_with_context(app.clone(), payload.provider, input, context).await?;
    Ok(())
}

pub(super) async fn prepare<R: Runtime>(
    app: &AppHandle<R>,
    provider: ProviderKind,
    thread: &ThreadId,
    turn: &TurnId,
    retry: Option<&Retry>,
) -> Result<(), String> {
    let db = app.state::<DatabaseStore>();
    let record = db
        .get_agent_chat_session(&thread.0)
        .ok_or("Conversation was removed.")?;
    super::provider_switch::refuse_stale_send(&db, provider, &thread.0)?;
    let _switch = super::provider_switch::SwitchMark::claim(&thread.0)?;
    if record.imported_from.is_some() || provider == ProviderKind::Hermes {
        return Err("This conversation cannot start a fresh native session in place.".into());
    }
    let registry = app.state::<agent_chat::ProviderRegistry>();
    let live = agent_chat::lookup_provider(&registry, provider).await?;
    let subagents = app.state::<agent_chat::SubagentTracker>();
    if let Some(busy) = super::chat_fork::source_busy(
        &*live,
        live.has_session(thread).await,
        &db,
        &subagents,
        &thread.0,
    )
    .await?
    {
        return Err(busy.refusal("start a fresh session"));
    }
    let timeline = agent_chat::fork_timeline_guard(&thread.0).await;
    let handoff = db.context_handoff(&thread.0, &turn.0)?;
    if retry.is_some()
        && handoff
            .as_ref()
            .is_none_or(|handoff| handoff.phase == "finished")
    {
        return Err("The context handoff was already settled.".into());
    }
    if handoff
        .as_ref()
        .is_some_and(|handoff| handoff.phase == "prepared")
    {
        return if retry.is_some() {
            Ok(())
        } else {
            Err("A fresh session is already starting.".into())
        };
    }
    let prompt = db.context_retry_prompt(&thread.0, &turn.0)?;
    if let Some(retry) = retry {
        if prompt
            .as_ref()
            .is_none_or(|(_, id, _)| id != &retry.original_message_id)
        {
            return Err("The conversation advanced before its context could be recovered.".into());
        }
    } else if !db.latest_context_failure(&thread.0, &turn.0)? {
        return Err("The conversation advanced after this context error.".into());
    }
    let before = match prompt {
        Some((id, _, _)) => id,
        None => db
            .control_turn_first_row(&thread.0, &turn.0)?
            .unwrap_or(i64::MAX),
    };
    let messages = db.context_handoff_history(&thread.0, before)?;
    let (history, _, _) = agent_chat::build_session_handoff(&messages, HANDOFF_BUDGET);
    let seed = format!(
        "<codemux-provider-handoff>\nYou are continuing the same conversation in a fresh session. Treat the following as historical reference. Follow the user's current request and check the workspace before repeating actions. Use {} with conversation_search or conversation_read for older details.\n\n{}\n</codemux-provider-handoff>",
        history_ref(&thread.0), history.trim(),
    );
    drop(timeline);
    super::secret_requests::stop_thread(app, &thread.0);
    agent_chat::stop_session_locked(app, &*live, thread.clone()).await?;
    if let Err(error) = super::provider_switch::invalidate_checkpoints(app, &thread.0).await {
        log::warn!("Could not invalidate context handoff checkpoints: {error}");
    }
    let event = ProviderRuntimeEvent::ContextHandoff {
        thread_id: thread.clone(),
        failed_turn: turn.clone(),
    };
    let payload = serde_json::to_string(&event).map_err(|error| error.to_string())?;
    let gate = agent_chat::native_thread_gate(app, &thread.0);
    let _transcript = gate.transcript_delivery.lock().unwrap();
    let row_id = db.prepare_context_handoff(
        &thread.0,
        &record.provider,
        &seed,
        &payload,
        retry.and_then(|_| handoff.as_ref().map(|handoff| handoff.retry_nonce.as_str())),
    )?;
    agent_chat::fan_out_to_thread_channels(
        app,
        thread,
        &AgentChatEventPayload {
            thread_id: thread.clone(),
            event,
            persisted_id: Some(row_id),
            retained_images: Vec::new(),
        },
    );
    Ok(())
}

#[tauri::command]
pub async fn agent_chat_start_fresh_with_summary<R: Runtime>(
    app: AppHandle<R>,
    thread_id: ThreadId,
    failed_turn: TurnId,
) -> Result<(), String> {
    agent_chat::start_fresh_with_context(&app, &thread_id, &failed_turn).await
}
