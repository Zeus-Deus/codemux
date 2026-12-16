# Summarizing context

The chat activity line shows **Summarizing context…** while a provider reports
context compaction. It uses the existing animated marker, replaces the ordinary
live activity header, and returns to normal activity when compaction finishes.
Finishing compaction does not finish the turn. Stop, failure, session teardown,
and thread restart clear the transient state. Child-agent compaction does not
change the parent chat's status.

## Provider coverage

| Provider | Signal | Coverage |
| --- | --- | --- |
| Claude Code | SDK `system.status` with `compacting`, cleared by status reset or `compact_boundary` | Supported |
| Codex | `item/started` and `item/completed` for `contextCompaction` | Supported |
| OpenCode | Assistant `message.updated` with `summary: true`; `time.completed` ends the activity | Supported |
| Cursor | ACP bridge does not forward summarization lifecycle | Existing activity fallback |
| Grok Build | Live xAI `auto_compact_started`, `auto_compact_completed`, `auto_compact_failed`, `auto_compact_cancelled` | Automatic compaction supported |

Detection uses provider events, not token thresholds, elapsed time, or phrases
in generated text. Versions that omit these signals retain ordinary activity.
A cold connection during an already-running compaction cannot reconstruct a
start event it never received. A warm chat remount preserves known compaction
while the backend confirms that the run remains live.

Hermes Desktop uses its gateway's explicit `status.update` kinds `compacting`
and `compacted`, with per-session activity state. Those gateway events are not
part of Codemux's provider transports.

ACP's [experimental compaction proposal](https://agentclientprotocol.com/rfds/session-compaction)
could extend coverage to Cursor. Advertising
`clientCapabilities.session.compaction` commits the client to ID-addressed
records, summary patches/chunks, timeline placement, and replay semantics. This
status-only feature does not advertise that broader contract. CLI adoption is
also required.

Cursor CLI **2026.09.10-fd3934a** was checked against its
[official ACP documentation](https://cursor.com/docs/cli/acp) and installed ACP
adapter. Its terminal UI handles internal `summaryStarted` / `summaryCompleted`
events, but its ACP adapter forwards only text, thinking, and tool-call events.
It does not forward the summary lifecycle or emit the experimental ACP
compaction updates. This is source inspection, not a live compaction test;
future versions may add support.

Grok Build exposes its own xAI extension independently of the
experimental ACP contract. The official source emits all four `auto_compact_*`
lifecycle events through `x.ai/session_notification` (also transported as
`_x.ai/session_notification`). Codemux accepts only live notifications for the
matching session, rejects `_meta.isReplay`, and leaves child-session activity
alone. No prompt ID is required: model-switch compaction can occur while idle.
The installed **1.0.30** binary contains all four event tags. Manual `/compact`
only reports completion in the inspected source, so its full duration cannot
be shown reliably. See Grok's
[notification definitions](https://github.com/xai-org/grok-build/blob/a28ee2b2063426e8816e380ccea528b9de95e5da/crates/codegen/xai-grok-shell/src/extensions/notification.rs)
and [compaction lifecycle](https://github.com/xai-org/grok-build/blob/a28ee2b2063426e8816e380ccea528b9de95e5da/crates/codegen/xai-grok-shell/src/session/compaction.rs).

OpenCode's signal is defined in its
[compaction implementation](https://github.com/anomalyco/opencode/blob/dev/packages/opencode/src/session/compaction.ts).

## Background compaction

Some providers prepare a summary while the conversation continues. They
choose when to use it and keep the messages that arrived after preparation
started. Preparing a summary can cost tokens even if it is never used.

Search Settings for **compaction**, or go to **Agents → Models & behavior →
Background compaction**. This choice applies to local chats on this device.
It leaves your provider configuration files unchanged.

- **Automatic** (default) uses each provider’s existing settings and defaults.
- **Enabled** asks supported providers to prepare summaries in advance. The
  provider still decides which plans, models and conversations qualify.
- **Disabled** turns off advance preparation where supported. Regular automatic
  compaction and manual commands such as `/compact` remain available.

| Provider | How the choice applies |
| --- | --- |
| Codex | When a local session starts or resumes, Codemux checks whether the app-server advertises [`async_compaction`](https://github.com/openai/codex/blob/rust-v0.177.4/codex-rs/core/src/session/async_compaction.rs). This feature is experimental. Automatic skips the check and sends no override. |
| Claude Code | Codemux passes [`precomputeCompactionEnabled`](https://code.claude.com/docs/en/settings-reference#precomputecompactionenabled) when starting or resuming a local session with an explicit choice. Claude reads the setting, but Anthropic does not guarantee precomputation in third-party SDK sessions. |
| OpenCode 2.3.1+ | [`compaction.background`](https://github.com/anomalyco/opencode/blob/v2.5.1/packages/schema/src/config/compaction.ts) applies the next time Codemux starts its shared server. Changing this setting leaves running chats alone. It does not change `compaction.auto`. |
| Hermes | The ACP interface has no session override. Versions with this feature follow `compression.prepare_ahead` in the selected profile’s `config.yaml`. See [Hermes recovery limits](../hermes-provider.md#compatibility-restrictions). |

Other providers, remote sessions and managed workflow attempts keep their own
configuration. Codemux never sends an extra `/compact` or edits conversation
files to simulate background preparation. A plugin can separately request idle
compaction of a Claude chat, which runs on the live session and can queue new
messages until it finishes.

## When context is full

**Settings → Agents → Continue in a fresh session when context is full** is
on by default. When the provider ends a turn with a recognized context-window
error, Codemux can open a fresh native session for the same chat and carry over
a bounded transcript. The divider marks where that session started. Codemux
retries the saved prompt once using the same attachments and per-turn options.
The original prompt stays in the transcript as a single message.

| Provider | Terminal error Codemux recognizes |
| --- | --- |
| Claude Code | SDK result `terminal_reason: prompt_too_long`, or the older failed result with the exact prompt-length diagnostic |
| Codex | Failed app-server turn with `codexErrorInfo: contextWindowExceeded` |
| OpenCode | `ContextOverflowError` on a session or assistant error |
| Cursor, Grok Build, Antigravity, and custom ACP | Failed prompt response or JSON-RPC error carrying the upstream `context_length_exceeded` code |

Provider compaction still runs first. An output-token cap, an in-progress
compaction, or a compaction lifecycle failure alone does not trigger a retry.
ACP has no standard overflow stop reason, so agents that omit the upstream
code keep their ordinary failure behavior.

If the retry also exceeds the window, **Start fresh with summary** opens a
session with recent history and leaves the next prompt up to you. Turning the
setting off disables the automatic continuation. Codemux also leaves recovery
manual when replacing the session would interrupt newer, queued, or delegated
work. If Codemux closes during recovery, it resumes a retry that had not reached
the native send boundary. If the provider may already have received the retry,
the prompt stays in the transcript for review.

## Visual evidence

Mock data at `http://localhost:1420`, captured with `codemux browser screenshot`.

Before:

![Ordinary working status](assets/summarizing-context/before.png)

After:

![Summarizing context status](assets/summarizing-context/after.png)
