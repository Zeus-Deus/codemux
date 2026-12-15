use super::outcome::{run_state, RunFacts, RunState, TurnEnd};
use super::{service, ControlCaller, ControlError, ErrorCode, NativeControlState};
use crate::database::agent_control::OperationReceipt;
use crate::database::message_delivery::DeliveryRecord;
use crate::database::DatabaseStore;
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use sha2::{Digest, Sha256};
use std::future::Future;
use std::sync::{Arc, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Manager, Runtime};
use tokio::sync::watch;
use tokio::time::Instant;

pub(crate) const FALLBACK_TICK: Duration = Duration::from_secs(5);
const MIN_EVALUATION_GAP: Duration = Duration::from_millis(100);

pub(crate) const DEFAULT_WAIT_MS: u64 = 50_000;
pub(crate) const MAX_OUTSIDE_WAIT_MS: u64 = 600_000;
pub(crate) const MAX_AGENT_WAIT_MS: u64 = 50_000;

pub(crate) fn max_wait_ms(caller: &ControlCaller) -> u64 {
    if caller.thread_id().is_some() { MAX_AGENT_WAIT_MS } else { MAX_OUTSIDE_WAIT_MS }
}

pub(crate) fn default_wait_ms(caller: &ControlCaller) -> u64 {
    DEFAULT_WAIT_MS.min(max_wait_ms(caller))
}

#[cfg(test)]
pub(crate) fn is_long_wait(tool: &str) -> bool {
    tool == "thread_wait"
}

#[derive(Clone, Default)]
pub(super) struct Change {
    generation: u64,
    thread: Option<Arc<str>>,
}

fn sender() -> &'static watch::Sender<Change> {
    static SIGNAL: OnceLock<watch::Sender<Change>> = OnceLock::new();
    SIGNAL.get_or_init(|| watch::channel(Change::default()).0)
}

pub(crate) fn signal(thread: Option<&str>) {
    signal_on(sender(), thread);
}

/// Authority changed for some caller (grant revoked, connector disabled):
/// every waiter re-authorizes.
pub(crate) fn signal_all() {
    signal(None);
}

pub(super) fn signal_on(sender: &watch::Sender<Change>, thread: Option<&str>) {
    sender.send_modify(|change| {
        change.generation = change.generation.wrapping_add(1);
        change.thread = thread.filter(|thread| !thread.is_empty()).map(Arc::from);
    });
}

pub(crate) struct Changes {
    rx: watch::Receiver<Change>,
    thread: String,
    seen: u64,
}

pub(crate) fn subscribe(thread: &str) -> Changes {
    subscribe_on(sender(), thread)
}

pub(super) fn subscribe_on(sender: &watch::Sender<Change>, thread: &str) -> Changes {
    let mut rx = sender.subscribe();
    let seen = rx.borrow_and_update().generation;
    Changes { rx, thread: thread.to_string(), seen }
}

impl Changes {
    pub(crate) async fn changed(&mut self) {
        loop {
            if self.rx.changed().await.is_err() {
                return std::future::pending().await;
            }
            let change = self.rx.borrow_and_update().clone();
            let coalesced = change.generation != self.seen.wrapping_add(1);
            self.seen = change.generation;
            if coalesced || change.thread.as_deref().is_none_or(|thread| thread == self.thread) {
                return;
            }
        }
    }
}

pub(crate) fn wakes_waiters(event: &crate::agent_provider::ProviderRuntimeEvent) -> bool {
    use crate::agent_provider::ProviderRuntimeEvent as E;
    matches!(
        event,
        E::SessionStateChanged { .. }
            | E::TurnCompleted { .. }
            | E::RequestOpened { .. }
            | E::RequestResolved { .. }
            | E::RequestResponseFailed { .. }
            | E::TurnQueued { .. }
            | E::QueuedTurnDispatched { .. }
            | E::QueuedTurnCancelled { .. }
            | E::QueuedTurnDisposed { .. }
            | E::QuestionsAsked { .. }
            | E::QuestionResolved { .. }
            | E::SubagentUpdated { .. }
            | E::RunStalled { .. }
            | E::UsageLimitReached { .. }
            | E::UsageResumeCancelled { .. }
    )
}

const MAX_FINAL_TEXT_CHARS: usize = 16_000;
const MAX_PENDING: usize = 20;
const MAX_QUESTION_TEXT_CHARS: usize = 2_000;
const MAX_QUESTION_TITLE_CHARS: usize = 500;
const MAX_QUESTION_OPTIONS: usize = 20;
const MAX_OPTION_CHARS: usize = 200;

fn bounded(text: &str, max: usize) -> String {
    text.chars().take(max).collect()
}

#[derive(Debug, Serialize, Default, Clone, PartialEq)]
pub(crate) struct Pending {
    approvals: Vec<PendingApproval>,
    questions: Vec<PendingQuestion>,
    secrets: Vec<PendingSecret>,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
struct PendingApproval {
    request_id: String,
    turn_id: String,
    request_kind: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    questions: Option<Value>,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
struct PendingQuestion {
    question_id: String,
    turn_id: String,
    text: String,
    questions: Vec<QuestionPrompt>,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
struct QuestionPrompt {
    title: String,
    options: Vec<String>,
}

#[derive(Debug, Serialize, Clone, PartialEq)]
struct PendingSecret {
    request_id: String,
    label: String,
    reason: String,
    expires_at_ms: i64,
}

impl Pending {
    fn read(db: &DatabaseStore, thread: &str, status: &Value) -> Result<Self, ControlError> {
        let text = |value: &Value| value.as_str().unwrap_or_default().to_string();
        let approvals = status["pending_approvals"].as_array().into_iter().flatten().take(MAX_PENDING)
            .map(|approval| PendingApproval {
                request_id: text(&approval["request_id"]),
                turn_id: text(&approval["turn_id"]),
                request_kind: text(&approval["request_kind"]),
                questions: approval.get("questions").filter(|questions| questions.is_array()).cloned(),
            })
            .collect();
        let questions = db.open_async_questions(thread, MAX_PENDING)?.into_iter()
            .map(|set| PendingQuestion {
                question_id: set.id,
                turn_id: set.source_turn_id,
                text: bounded(&set.text, MAX_QUESTION_TEXT_CHARS),
                questions: set.questions.into_iter().take(MAX_PENDING).map(|question| QuestionPrompt {
                    title: bounded(&question.title, MAX_QUESTION_TITLE_CHARS),
                    options: question.options.iter().take(MAX_QUESTION_OPTIONS).map(|option| bounded(option, MAX_OPTION_CHARS)).collect(),
                }).collect(),
            })
            .collect();
        let secrets = crate::commands::secret_requests::open_for_thread(thread).into_iter().take(MAX_PENDING)
            .map(|card| PendingSecret { request_id: card.id, label: card.label, reason: card.reason, expires_at_ms: card.expires_at_ms })
            .collect();
        Ok(Self { approvals, questions, secrets })
    }

    fn is_empty(&self) -> bool {
        self.approvals.is_empty() && self.questions.is_empty() && self.secrets.is_empty()
    }

    fn ids(&self) -> Vec<String> {
        let mut ids: Vec<String> = self.approvals.iter().map(|a| format!("a:{}", a.request_id))
            .chain(self.questions.iter().map(|q| format!("q:{}", q.question_id)))
            .chain(self.secrets.iter().map(|s| format!("s:{}", s.request_id)))
            .collect();
        ids.sort();
        ids
    }
}

#[derive(Debug, Clone, PartialEq)]
struct FinalMessage {
    id: i64,
    text: String,
    truncated: bool,
}

impl FinalMessage {
    fn bounded((id, text): (i64, String)) -> Self {
        let truncated = text.chars().nth(MAX_FINAL_TEXT_CHARS).is_some();
        let text = if truncated { bounded(&text, MAX_FINAL_TEXT_CHARS) } else { text };
        Self { id, text, truncated }
    }
}

pub(super) fn cursor(state: RunState, current_turn: Option<&str>, settled: bool, pending: &[String]) -> String {
    let digest = Sha256::digest(json!([state, current_turn, settled, pending]).to_string());
    digest.iter().take(8).map(|byte| format!("{byte:02x}")).collect()
}

pub(crate) struct WaitView {
    status: Value,
    settled: bool,
    ended: bool,
    end_known: bool,
    selected_turn: Option<Value>,
    turn_id: Option<String>,
    state: RunState,
    failure: Option<&'static str>,
    pending: Pending,
    paused_until_ms: Option<i64>,
    final_message: Option<FinalMessage>,
    cursor: String,
    operation: Option<Value>,
}

impl WaitView {
    fn into_result(self, timed_out: bool) -> Value {
        let final_message = self.final_message.as_ref();
        let mut result = json!({
            "timed_out": timed_out,
            "settled": self.settled,
            "status": self.status,
            "selected_turn": self.selected_turn,
            "state": self.state,
            "turn_id": self.turn_id,
            "failure": self.failure,
            "final_text": final_message.map(|message| message.text.as_str()),
            "final_text_truncated": final_message.is_some_and(|message| message.truncated),
            "final_message_id": final_message.map(|message| message.id),
            "pending": self.pending,
            "paused_until_ms": self.paused_until_ms,
            "wait_cursor": self.cursor,
        });
        if let Some(operation) = self.operation {
            result["operation"] = operation;
        }
        result
    }

    pub(super) fn into_status(self) -> Value {
        let mut status = self.status;
        status["state"] = json!(self.state);
        status["failure"] = json!(self.failure);
        status["pending"] = json!(self.pending);
        status["paused_until_ms"] = json!(self.paused_until_ms);
        status["wait_cursor"] = json!(self.cursor);
        status
    }
}

#[derive(Clone, Copy, Debug)]
pub(crate) enum Selected<'a> {
    Thread(Option<&'a str>),
    Run(&'a str),
}

impl<'a> Selected<'a> {
    fn of(named: Option<&'a str>, adopted: Option<&'a str>) -> Self {
        named.map_or(Selected::Thread(adopted), Selected::Run)
    }

    fn turn(self) -> Option<&'a str> {
        match self {
            Selected::Thread(turn) => turn,
            Selected::Run(turn) => Some(turn),
        }
    }
}

pub(crate) async fn observe<R: Runtime>(app: &AppHandle<R>, target: &service::Target, selected: Selected<'_>) -> Result<WaitView, ControlError> {
    let status = service::thread_status(app, json!({"workspace_id": target.workspace_id, "thread_id": target.thread_id}));
    observe_with(app, target, selected, status).await
}

pub(super) async fn observe_with<R: Runtime>(
    app: &AppHandle<R>,
    target: &service::Target,
    selected: Selected<'_>,
    status: impl Future<Output = Result<Value, ControlError>>,
) -> Result<WaitView, ControlError> {
    let follows_thread = matches!(selected, Selected::Thread(_));
    let selected = selected.turn();
    let thread = target.thread_id.as_str();
    let launch_open = app.state::<DatabaseStore>().control_thread_launch_open(thread, &app.state::<NativeControlState>().epoch)?;
    let status = status.await?;
    let db = app.state::<DatabaseStore>();
    let current = status["turn_id"].as_str();
    let selected_event = match selected {
        Some(turn) => db.control_turn_outcome(thread, turn)?,
        None => None,
    };
    let settled = match selected {
        None => status["settled"] == true,
        Some(turn) => selected_event.is_some() && (status["settled"] == true || current.is_some_and(|current| current != turn)),
    };
    let selected_turn = selected_event.as_ref().map(|event| json!({
        "turn_id": event["turn_id"],
        "outcome": super::state::turn_outcome(event["status"]["kind"].as_str(), event["status"]["subtype"].as_str()).1,
    }));
    let turn_id = selected.or(current);
    let (on_record, delivering) = match turn_id {
        None => (db.control_last_thread_run_event(thread)?, db.has_inflight_message_deliveries(thread)?),
        Some(_) => (None, false),
    };
    let run_named = on_record.as_ref().is_some_and(|event| event["turn_id"].as_str().is_some_and(|turn| !turn.is_empty()));
    let starting = turn_id.is_none() && (launch_open || run_named || delivering);
    let settled = settled && !starting;
    let is_current = selected.is_none_or(|turn| current == Some(turn));
    let pending = Pending::read(&db, thread, &status)?;
    let paused_until_ms = if is_current {
        db.get_agent_chat_usage_resume(thread).and_then(|resume| resume.resume_at_ms)
    } else {
        None
    };
    let end_event = match (selected, turn_id) {
        (Some(_), _) => selected_event,
        (None, Some(turn)) => db.control_turn_outcome(thread, turn)?,
        (None, None) => None,
    };
    let live_end = status["last_turn"].as_object()
        .filter(|last| turn_id.is_some_and(|turn| last.get("turn_id").and_then(Value::as_str) == Some(turn)))
        .and_then(|last| last.get("status"));
    let end = end_event.as_ref().map(|event| TurnEnd::of_json(&event["status"])).or(live_end.map(TurnEnd::of_json));
    let (superseded, unknown) = match selected {
        Some(turn) if !is_current && end.is_none() => {
            let first = db.control_turn_first_row(thread, turn)?;
            let newer = match (first, current) {
                (Some(first), Some(current)) => db.control_turn_first_row(thread, current)?.is_some_and(|row| row > first),
                _ => false,
            };
            (newer, first.is_none())
        }
        _ => (false, false),
    };
    if unknown && at_rest(&db, thread, &status)? {
        return Err(ControlError::new(ErrorCode::InvalidTarget, "This thread has no run with this turn_id"));
    }
    let vanished = turn_id.is_some() && is_current && status["settled"] == true && end.is_none();
    let never_ran = turn_id.is_none()
        && !starting
        && (settled || (at_rest(&db, thread, &status)? && on_record.is_none()));
    let held = is_current && status["phase"] == "needs_attention";
    let named_end = !follows_thread && held && end_event.is_some();
    let ended = settled || vanished || superseded || never_ran || named_end;
    let final_message = match turn_id {
        Some(turn) if ended => db.control_turn_final_text(thread, turn)?.map(FinalMessage::bounded),
        _ => None,
    };
    let (state, failure) = if follows_thread && held && pending.is_empty() {
        (RunState::Failed, Some("delivery_needs_attention"))
    } else if never_ran {
        (RunState::Done, None)
    } else {
        let (state, failure) = run_state(&RunFacts {
            ended,
            end,
            last_text: final_message.as_ref().map(|message| message.text.as_str()),
            open_requests: is_current && !pending.is_empty(),
            resume_armed: paused_until_ms.is_some(),
        });
        (state, failure.map(|failure| failure.code()))
    };
    let cursor = cursor(state, current, settled, &pending.ids());
    let end_known = end.is_some();
    let turn_id = turn_id.map(str::to_owned);
    Ok(WaitView { status, settled, ended, end_known, selected_turn, turn_id, state, failure, pending, paused_until_ms, final_message, cursor, operation: None })
}

fn at_rest(db: &DatabaseStore, thread: &str, status: &Value) -> Result<bool, ControlError> {
    if status["settled"] == true {
        return Ok(true);
    }
    let empty = |key: &str| status[key].as_array().is_none_or(Vec::is_empty);
    Ok(status["phase"] == "unknown" && empty("queued_ids") && empty("uncertain_queued_ids") && !db.has_inflight_message_deliveries(thread)?)
}

enum Placement {
    NotStarted,
    Run(String),
    Ended(&'static str),
}

impl Placement {
    fn of(db: &DatabaseStore, principal: &str, receipt: &OperationReceipt) -> Result<Self, ControlError> {
        let result = receipt.result.as_ref().unwrap_or(&Value::Null);
        let text = |value: &Value| value.as_str().filter(|text| !text.is_empty()).map(str::to_owned);
        let queued = result["accepted_as"] == "queued" || text(&result["turn"]["queued_id"]).is_some();
        match receipt.state.as_str() {
            "failed" => Ok(Self::Ended("operation_failed")),
            "needs_attention" => Ok(Self::Ended("delivery_needs_attention")),
            "succeeded" => match text(&result["turn"]["turn_id"]) {
                Some(turn) => Ok(Self::Run(turn)),
                None if queued && receipt.tool == "thread_launch" => Ok(db.control_launch_delivery(principal, &receipt.operation_id)?
                    .map_or(Self::NotStarted, |delivery| Self::of_delivery(&delivery))),
                None if queued => Ok(Self::NotStarted),
                None => Err(ControlError::new(ErrorCode::InvalidTarget, "This operation started no run (a launch without a message); wait on the thread instead")),
            },
            _ => Ok(Self::NotStarted),
        }
    }

    fn of_delivery(delivery: &DeliveryRecord) -> Self {
        match delivery.state.as_str() {
            "cancelled" | "rejected" => Self::Ended("operation_failed"),
            "held" | "held_unknown" => Self::Ended("delivery_needs_attention"),
            _ => match delivery.turn_id.as_deref().filter(|turn| !turn.is_empty()) {
                Some(turn) => Self::Run(turn.to_owned()),
                None => Self::NotStarted,
            },
        }
    }
}

async fn observe_operation<R: Runtime>(app: &AppHandle<R>, caller: &ControlCaller, target: &service::Target, operation: &str) -> Result<WaitView, ControlError> {
    let epoch = app.state::<NativeControlState>().epoch.clone();
    let receipt = app.state::<DatabaseStore>().control_operation(&caller.principal, operation, &epoch)?
        .ok_or_else(|| ControlError::new(ErrorCode::OperationNotFound, "No operation belongs to this client and ID"))?;
    if !matches!(receipt.tool.as_str(), "thread_launch" | "thread_send") {
        return Err(ControlError::new(ErrorCode::InvalidTarget, "operation_id must name a thread_launch or thread_send"));
    }
    if receipt.workspace_id.as_deref() != Some(target.workspace_id.as_str()) || receipt.thread_id.as_deref() != Some(target.thread_id.as_str()) {
        return Err(ControlError::new(ErrorCode::InvalidTarget, "This operation is for another workspace or thread"));
    }
    let placement = Placement::of(&app.state::<DatabaseStore>(), &caller.principal, &receipt)?;
    let mut view = match placement {
        Placement::Run(turn) => observe(app, target, Selected::Run(&turn)).await?,
        Placement::NotStarted => before_run(app, target, None).await?,
        Placement::Ended(failure) => before_run(app, target, Some(failure)).await?,
    };
    view.operation = Some(json!({"operation_id": receipt.operation_id, "state": receipt.state, "error": receipt.error}));
    Ok(view)
}

async fn before_run<R: Runtime>(app: &AppHandle<R>, target: &service::Target, failure: Option<&'static str>) -> Result<WaitView, ControlError> {
    let thread = match observe(app, target, Selected::Thread(None)).await {
        Ok(view) => Some(view),
        Err(error) if matches!(error.code, ErrorCode::ThreadNotFound | ErrorCode::WorkspaceNotFound) => None,
        Err(error) => return Err(error),
    };
    let blocked = thread.as_ref().is_some_and(|view| view.state == RunState::NeedsInput);
    let state = match failure {
        Some(_) => RunState::Failed,
        None if blocked => RunState::NeedsInput,
        None => RunState::Running,
    };
    let (status, pending, paused_until_ms) = match thread {
        Some(view) => (view.status, view.pending, view.paused_until_ms),
        None => (Value::Null, Pending::default(), None),
    };
    let cursor = cursor(state, None, false, &pending.ids());
    Ok(WaitView {
        status, settled: false, ended: failure.is_some(), end_known: false, selected_turn: None, turn_id: None,
        state, failure, pending, paused_until_ms, final_message: None, cursor, operation: None,
    })
}

async fn read<R: Runtime>(app: &AppHandle<R>, caller: &ControlCaller, target: &service::Target, operation: Option<&str>, selected: Selected<'_>) -> Result<WaitView, ControlError> {
    match operation {
        Some(operation) => observe_operation(app, caller, target, operation).await,
        None => observe(app, target, selected).await,
    }
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Args {
    workspace_id: String,
    thread_id: String,
    turn_id: Option<String>,
    operation_id: Option<String>,
    timeout_ms: Option<u64>,
    since: Option<String>,
}

pub(crate) async fn thread_wait<R: Runtime>(app: &AppHandle<R>, caller: &ControlCaller, args: Value) -> Result<Value, ControlError> {
    let args: Args = service::parse(args)?;
    let maximum = max_wait_ms(caller);
    let timeout = args.timeout_ms.unwrap_or_else(|| default_wait_ms(caller));
    if !(1..=maximum).contains(&timeout) {
        return Err(ControlError::new(ErrorCode::InvalidArguments, format!("timeout_ms must be between 1 and {maximum}")));
    }
    if let Some(turn) = &args.turn_id { service::identifier(turn, "turn_id", 256)?; }
    if let Some(operation) = &args.operation_id { service::identifier(operation, "operation_id", 256)?; }
    if args.turn_id.is_some() && args.operation_id.is_some() {
        return Err(ControlError::new(ErrorCode::InvalidArguments, "Pass turn_id or operation_id, not both"));
    }
    if let Some(since) = &args.since { service::identifier(since, "since", 64)?; }
    let deadline = Instant::now() + Duration::from_millis(timeout);
    let target = service::Target { workspace_id: args.workspace_id, thread_id: args.thread_id };
    let operation = args.operation_id.as_deref();
    let mut changes = subscribe(&target.thread_id);
    service::authorize(app, caller)?;
    let named = args.turn_id.as_deref();
    let first = read(app, caller, &target, operation, Selected::of(named, None)).await?;
    if args.turn_id.is_none() && operation.is_none() && args.since.is_none() && first.settled {
        return Ok(first.into_result(false));
    }
    if caller.thread_id() == Some(target.thread_id.as_str()) {
        return Err(ControlError::new(ErrorCode::InvalidTarget, "A chat cannot wait for its own run"));
    }
    let adopt = operation.is_none() && !first.settled && !first.end_known;
    let adopted = adopt.then(|| first.turn_id.clone()).flatten();
    let baseline = args.since.clone().unwrap_or_else(|| first.cursor.clone());
    let mut view = first;
    let mut evaluated = Instant::now();
    loop {
        let changed = view.cursor != baseline;
        let returns = if args.since.is_some() { changed } else { view.ended || changed };
        if returns { return Ok(view.into_result(false)); }
        if Instant::now() >= deadline { return Ok(view.into_result(true)); }
        tokio::select! {
            biased;
            _ = caller.revoked() => {
                return Err(ControlError::new(ErrorCode::StaleCaller, "Wait ended: the calling chat was stopped or narrowed"));
            }
            _ = changes.changed() => {}
            _ = tokio::time::sleep(FALLBACK_TICK) => {}
            _ = tokio::time::sleep_until(deadline) => {}
        }
        let next = evaluated + MIN_EVALUATION_GAP;
        if Instant::now() < next {
            tokio::time::sleep_until(next.min(deadline)).await;
        }
        service::authorize(app, caller)?;
        view = read(app, caller, &target, operation, Selected::of(named, adopted.as_deref())).await?;
        evaluated = Instant::now();
    }
}

pub(crate) async fn thread_status<R: Runtime>(app: &AppHandle<R>, args: Value) -> Result<Value, ControlError> {
    let target: service::Target = service::parse(args)?;
    Ok(observe(app, &target, Selected::Thread(None)).await?.into_status())
}
