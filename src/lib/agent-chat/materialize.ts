import { selectProviderCommands, useProviderCommandsStore } from "@/stores/provider-commands-store";
import { useProviderRuntimeIntent } from "@/stores/provider-runtime-intent-store";
import {
  activateWorkspace,
  agentChatSendTurn,
  agentChatStartSession,
  applyPreset,
  createTab,
  createEmptyWorkspace,
  createWorkspaceOnHost,
  createWorktreeWorkspaceResult,
  generateBranchName,
  generateRandomBranchName,
  generateWorkspaceTitle,
  getHomeDir,
  renameWorkspace,
  type WorkspaceCreateResult,
  type InitialChatPane,
} from "@/tauri/commands";
import { type ChatMode } from "@/stores/agent-chat-store";
import { useAppStore } from "@/stores/app-store";
import { utilitySelectionFromStores } from "@/lib/utility-agent";
import type { ChatDraft, DraftId } from "@/stores/chat-draft-store";
import type { TerminalPreset } from "@/tauri/types";
import { randomUUID } from "@/lib/uuid";
import { PartialPresetLaunchError } from "@/lib/partial-preset-launch";
import { focusConfirmedPresetTab } from "@/lib/confirmed-preset-tabs";

import {
  deriveTitleFromFirstMessage,
  isDefaultWorkspaceTitle,
} from "./derive-title";
import { defaultPermissionModeForProvider } from "./capability-defaults";
import { launchAgentChatPane } from "./launch-pane";
import { applyAllPrefixes } from "./mode-prefix";
import {
  codexTurnPermissionOverride,
  normalizeChatModeForProvider,
} from "./mode-compatibility";
import { formatProviderError } from "./provider-error";
import type { UserMessageImage } from "./types";
import type { ResolvedSkillSelection } from "./skill-tokens";
import { waitForWorkspaceCwd } from "./wait-for-workspace-cwd";

/**
 * Mutations performed as `materializeAndSend` progresses. Kept as a bag
 * of plain functions so the flow is trivially mockable in tests and so
 * the lib module stays free of direct store imports.
 */
export interface MaterializeActions {
  /** Marks the draft as in-flight. Called first. */
  markPromoting: (id: DraftId) => void;
  /** Records the workspace + pane created by step 2 BEFORE the
   *  session-start step. If a later step fails, this lets
   *  AgentChatPane recover the orphaned partial-materialise on
   *  click-into-workspace instead of leaving it permanently stuck. */
  markMaterialized: (
    id: DraftId,
    materializedTo: NonNullable<ChatDraft["materializedTo"]>,
  ) => void;
  /** Records the materialised workspace / pane / thread on the draft. */
  markPromoted: (
    id: DraftId,
    promotedTo: NonNullable<ChatDraft["promotedTo"]>,
  ) => void;
  /** Records a send failure so the composer can surface retry UI. */
  markSendFailed: (id: DraftId, error: string) => void;
  /** Keeps a successfully launched terminal preset's unsent prompt for manual entry. */
  markManualPromptRequired: (id: DraftId) => void;
  /** Keeps an unsent prompt without claiming a reachable agent tab. */
  markPromptRetained: (id: DraftId) => void;
  /** Idempotent — ensures a slice exists on the agent-chat store for
   *  the pre-minted `thread_id` so the optimistic user message has a
   *  home before the live pane mounts. */
  ensureThread: (threadId: string) => void;
  /** Writes the optimistic user message into the agent-chat slice so
   *  the live pane renders it as soon as it takes over. `images` (when
   *  present) carries the turn's staged images as `data:` URLs so the
   *  bubble shows their thumbnails without waiting for a round-trip.
   *  Signature matches the store action so `chat.appendUserMessage`
   *  can be passed straight through. */
  appendUserMessage: (
    threadId: string,
    text: string,
    clientNonce?: string,
    images?: UserMessageImage[],
  ) => void;
  /** Roll back the optimistic user message (matched by `clientNonce`)
   *  when a step fails before/at send. Mirrors the warm-send path's
   *  nonce rollback so a failed first send never strands an orphan
   *  bubble in the pre-minted thread slice. */
  removeUserMessageByNonce: (threadId: string, clientNonce: string) => void;
  // ── Stage C Effort-lock fix: mirror the draft's session config
  //    onto the agent-chat slice so the ReasoningPicker (which gates
  //    on `slice.model`) renders correctly when `AgentChatPane`
  //    mounts post-materialize, and `restartSessionWith` has a
  //    non-null launch mode to compare against.
  /** Seed the slice's `model` with the draft's model id. */
  setModel: (threadId: string, model: string | null) => void;
  /** Seed the slice's user-visible `permissionMode`. */
  setPermissionMode: (threadId: string, mode: string) => void;
  /** Seed the slice's `sessionLaunchMode` — the permission mode the
   *  session was actually started under. Used by the restart
   *  detection (`sessionLaunchMode !== permissionMode` → restart). */
  setSessionLaunchMode: (threadId: string, mode: string | null) => void;
  /** Seed the slice's reasoning/effort level. `null` clears to default. */
  setEffort: (threadId: string, effort: string | null) => void;
  /** Seed the slice's context-window selection. `null` clears. */
  setContextWindow: (threadId: string, contextWindow: string | null) => void;
  /** Seed the slice's premium speed-tier choice. */
  setServiceTier: (threadId: string, serviceTier: string) => void;
  /** Seed the slice's composer mode pill. Stage 3 onward. */
  setMode: (threadId: string, mode: ChatMode) => void;
  /** Rebind path-derived skill ids when deferred worktree creation changes
   * the session cwd. Omitted by store-free tests and non-UI callers. */
  refreshSkillSelection?: (
    selection: ResolvedSkillSelection,
    effectiveCwd: string,
  ) => Promise<ResolvedSkillSelection>;
  /** Read at dispatch time so Settings changes made while a draft is open
   * constrain backend revalidation as well as popup discovery. */
  getIncludePlugins?: () => boolean;
}

export type MaterializeResult =
  | {
      success: true;
      workspaceId: string;
      paneId: string;
      threadId: string;
      /** Terminal preset launched, but its prompt is still in the draft. */
      manualPromptRequired?: boolean;
      /** A commandless shell opened; the draft remains without agent guidance. */
      retainedDraft?: boolean;
      /** Earlier CLI commands reached their tabs before a later one failed. */
      partialPreset?: {
        confirmedTabId: string | null;
        confirmedCommands: number;
        openTabCount: number | null;
        totalCommands: number;
      };
    }
  | { success: false; error: string };

/** Phases surfaced through `materializeAndSend`'s `onPhase` hook so the
 *  draft surface can advance a status line as the real work progresses. */
export type MaterializePhase =
  | "creating-on-host"
  | "creating-worktree"
  | "creating-workspace"
  | "starting-session"
  | "sending";

/**
 * Promote a draft into a real workspace and send the first turn.
 *
 * Order of operations:
 *   1. Mark the draft as promoting (clears any prior `lastSendError`).
 *   2. Resolve-or-create the target workspace.
 *   3. Create a chat pane on that workspace.
 *   4. Seed the agent-chat slice with an optimistic user message so
 *      the live pane renders it without waiting for a backend echo.
 *   5. Start the provider session using the draft's pre-minted
 *      `thread_id` so the live pane mounts against the same slice and
 *      transition is flicker-free.
 *   6. Send the first turn.
 *   7. Activate the workspace so the sidebar + main area flip from the
 *      draft surface to the real pane tree.
 *
 * Failure policy: any step returns an error, which the caller surfaces
 * via `markSendFailed` and a retry affordance. Workspace + pane
 * resources created by earlier steps are intentionally NOT rolled back
 * — the user can retry the send, close the workspace, or dismiss.
 */
export async function materializeAndSend(
  draft: ChatDraft,
  text: string,
  cwd: string,
  actions: MaterializeActions,
  /** Concatenated skill bodies extracted from `text` by the caller —
   *  caller parses against its own skills registry so this lib stays
   *  free of store imports. `null` when the draft mentions no skills. */
  skillBodies: string | ResolvedSkillSelection | null = null,
  /** Step 8 Stage 2 — pre-built attachment block from the draft's
   *  staged attachments. Caller is responsible for snapshotting
   *  `stagedAttachments` and running `buildAttachmentBlock` so this
   *  lib stays free of store imports. `null` when the draft has no
   *  attachments. */
  attachmentBlock: string | null = null,
  /** Image attachments as staged-file references
   *  (`{ path, media_type }`) — the bytes were written to disk at attach
   *  time, so the turn never marshals them across IPC as a JSON
   *  `number[]`. Caller pre-extracts via `buildImageRefs` so this lib
   *  stays free of store imports. Defaults to empty so existing call
   *  sites keep compiling. */
  images: Array<{ path: string; media_type: string }> = [],
  /** Display shape of the same staged images (`data:` URLs), for the
   *  optimistic user bubble's thumbnails. Distinct from `images` above,
   *  which is the raw-bytes wire shape the SDK needs. Caller
   *  pre-extracts via `buildImageDisplaySources` so this lib stays free
   *  of store imports. Defaults to empty so existing call sites keep
   *  compiling. */
  imageDisplaySources: UserMessageImage[] = [],
  /** Thread Scope redesign — project root to fork a deferred worktree
   *  from, when `draft.checkoutMode === "worktree"`. `null` (the
   *  default) keeps the pre-existing target-resolution behavior
   *  (`"current"` checkout, or a `home`/`existing_workspace` target
   *  where there is nothing to fork). The caller resolves this because
   *  `draft.target` alone doesn't carry a project path for
   *  `existing_workspace` targets — see `DraftChatSurface`'s
   *  `existingWorkspaceProjectRoot`. */
  worktreeProjectPath: string | null = null,
  /** Instant-feedback hook — invoked as the flow advances through its
   *  real phases so the draft surface can drive a status line
   *  ("Creating worktree…" / "Starting session…" / "Sending…") that
   *  tracks the actual work instead of a bare spinner. Optional; a
   *  no-op by default. */
  onPhase: (phase: MaterializePhase) => void = () => {},
  /** Create and send without selecting the workspace or its pane.
   *  `firstTurn` replaces the provider turn: the workspace, pane and
   *  session are still created, but no user bubble is appended and no
   *  turn is sent; the hook runs instead (used by `/workflow`). */
  options: {
    background?: boolean;
    firstTurn?: (target: { workspaceId: string; paneId: string; threadId: string }) => Promise<void>;
  } = {},
): Promise<MaterializeResult> {
  actions.markPromoting(draft.draftId);

  // The backend refuses skills on a device thread, so fail before creating
  // anything rather than after the workspace and session exist. The caller
  // keeps the draft text, skill tokens included.
  if (sendsSkillsToDevice(draft, skillBodies)) {
    actions.markSendFailed(draft.draftId, DEVICE_SKILLS_UNSUPPORTED);
    return { success: false, error: DEVICE_SKILLS_UNSUPPORTED };
  }

  // Instant feedback (Bug 2 fix): seed the pre-minted thread slice and
  // append the optimistic user bubble BEFORE any workspace/session work.
  // The thread id is pre-minted so the slice can exist now; the draft
  // surface renders this bubble immediately (no more staring at a dead
  // composer for seconds). A client nonce lets us roll the bubble back
  // if any step below fails.
  const clientNonce = randomUUID();
  actions.ensureThread(draft.threadId);
  seedSliceFromDraft(draft, actions);
  if (!options.firstTurn) {
    actions.appendUserMessage(
      draft.threadId,
      text,
      clientNonce,
      imageDisplaySources,
    );
  }
  const hostId = draftHostId(draft);
  onPhase(
    hostId !== null
      ? "creating-on-host"
      : worktreeProjectPath
        ? "creating-worktree"
        : "creating-workspace",
  );

  // 1. Resolve the target workspace. A device target wins outright: the
  //    device creates the checkout (or worktree) itself. Otherwise a
  //    `"worktree"` checkout mode
  //    takes priority over the target-kind switch below: instead of
  //    reusing/creating a workspace on the project's existing
  //    checkout, it creates a brand-new sibling worktree (deferred
  //    from the checkout popover's immediate-create UX, so the name
  //    can be auto-derived from `text` — the first message — exactly
  //    like the CLI does). `effectiveCwd` starts as the caller's
  //    resolved cwd and is swapped for the freshly-created worktree's
  //    real cwd below so the pane + session launch inside the new
  //    worktree, not the original checkout.
  //
  //    HARD INVARIANT: a `"worktree"` submit must NEVER
  //    create the pane or start the session at the parent/project-root
  //    cwd. The new worktree workspace only reaches the app-store via
  //    the async `app-state-changed` event, so a synchronous read-back
  //    ~always missed and silently launched the agent in the user's
  //    real checkout. `waitForWorkspaceCwd` awaits the store landing the
  //    workspace; on timeout we fail the send (draft text preserved via
  //    the existing markSendFailed pathway) rather than proceeding.
  let workspaceId: string;
  let effectiveCwd = cwd;
  try {
    if (hostId !== null) {
      const created = await createDraftWorkspaceOnHost(
        draft,
        hostId,
        text,
        options.background ? false : undefined,
      );
      workspaceId = created.workspaceId;
      if (!created.cwd) {
        const message =
          "Timed out resolving the workspace on the device. Please send again.";
        actions.removeUserMessageByNonce(draft.threadId, clientNonce);
        actions.markSendFailed(draft.draftId, message);
        return { success: false, error: message };
      }
      effectiveCwd = created.cwd;
    } else if (draft.checkoutMode === "worktree" && worktreeProjectPath) {
      const created = await createDeferredWorktree(
        worktreeProjectPath,
        draft.worktreeName ?? "",
        draft.baseBranch ?? "",
        text,
        initialChatForDraft(draft),
        ...(options.background ? [false] as const : []),
      );
      workspaceId = created.workspaceId;
      // Prefer the cwd the create response carries (contract item 6);
      // only fall back to the `app-state-changed` poll when an older
      // backend omits it.
      const worktreeCwd = created.cwd ?? (await waitForWorkspaceCwd(workspaceId));
      if (!worktreeCwd) {
        const message =
          "Timed out resolving the new worktree's location. Please send again.";
        actions.removeUserMessageByNonce(draft.threadId, clientNonce);
        actions.markSendFailed(draft.draftId, message);
        return { success: false, error: message };
      }
      effectiveCwd = worktreeCwd;
    } else {
      switch (draft.target.kind) {
        case "home": {
          const created = await createHomeRootedWorkspace(
            text,
            initialChatForDraft(draft),
            options.background ? false : undefined,
          );
          workspaceId = created;
          break;
        }
        case "project":
          workspaceId = await createProjectWorkspace(
            draft.target.projectPath,
            text,
            initialChatForDraft(draft),
            options.background ? false : undefined,
          );
          break;
        case "existing_workspace":
          workspaceId = draft.target.workspaceId;
          break;
      }
    }
  } catch (err) {
    const message = errorMessage(err);
    actions.removeUserMessageByNonce(draft.threadId, clientNonce);
    actions.markSendFailed(draft.draftId, message);
    return { success: false, error: message };
  }

  let exactSkillSelection =
    skillBodies && typeof skillBodies === "object" ? skillBodies : null;
  // Skill rebinding lists skills on this machine, which can't see a
  // device's paths. A device thread carries no skills (refused above).
  if (exactSkillSelection && actions.refreshSkillSelection && hostId === null) {
    try {
      exactSkillSelection = await actions.refreshSkillSelection(
        exactSkillSelection,
        effectiveCwd,
      );
    } catch (err) {
      const message = errorMessage(err);
      actions.removeUserMessageByNonce(draft.threadId, clientNonce);
      actions.markSendFailed(draft.draftId, message);
      return { success: false, error: message };
    }
  }

  // 2. Create a chat pane on that workspace. A draft submit is explicit
  // user intent for `draft.provider`, so go through `launchAgentChatPane`:
  // it records runtime intent before the pane exists. Otherwise, if
  // start_session/send_turn fails below, the mounted pane sits gated on
  // "Starting session…" until the user happens to click it.
  let paneId: string;
  try {
    // Pass the draft's pre-minted thread id so the pane is published
    // already bound to it. Otherwise the pane exists unbound until
    // `start_session` below returns, and another client mounting it in
    // that window starts a second session on the same pane.
    paneId = await launchAgentChatPane(
      workspaceId,
      draft.provider,
      effectiveCwd,
      null,
      draft.threadId,
      ...(options.background ? [false] as const : []),
    );
  } catch (err) {
    const message = errorMessage(err);
    actions.removeUserMessageByNonce(draft.threadId, clientNonce);
    actions.markSendFailed(draft.draftId, message);
    return { success: false, error: message };
  }

  // Record the partial materialisation BEFORE attempting the
  // session-start step. If start_session or send_turn fails below,
  // AgentChatPane reads `materializedTo.workspaceId` to find this
  // draft when the user clicks the workspace in the sidebar, and
  // finishes the half-completed materialise rather than minting a
  // brand-new orphan thread alongside it. The pane it finds is already
  // bound to `draft.threadId` (see the launch above), so it recovers
  // from its bound branch and re-starts under the same thread — which
  // the backend's claim accepts as a no-op rebinding.
  actions.markMaterialized(draft.draftId, {
    workspaceId,
    paneId,
    threadId: draft.threadId,
  });

  // 3. The optimistic user bubble + slice seed already happened at the
  //    top of this function (instant feedback). Nothing to do here.

  // 4. Start the provider session with the draft's pre-minted thread
  //    id. The backend accepts the caller's id verbatim (verified on
  //    the Claude adapter at claude/mod.rs:162), so the live pane's
  //    later `ensureThread(pane.thread_id)` lands on the same slice we
  //    just seeded — no migration, no flicker.
  onPhase("starting-session");
  try {
    await agentChatStartSession(paneId, draft.provider, {
      thread_id: draft.threadId,
      cwd: effectiveCwd,
      model: draft.model,
      resume_cursor: null,
      permission_mode: effectivePermissionMode(draft),
      effort: draft.effort,
      context_window: draft.contextWindow,
      service_tier: draft.serviceTier ?? "default",
      additional_directories: [],
      env: null,
      ...(draft.importedHistoryThreadId && {
        extra: { imported_history_thread_id: draft.importedHistoryThreadId },
      }),
    });
  } catch (err) {
    const message = errorMessage(err);
    actions.removeUserMessageByNonce(draft.threadId, clientNonce);
    actions.markSendFailed(draft.draftId, message);
    return { success: false, error: message };
  }

  // 5. Send the first turn. Mode wrappers (ASK / DEBUG) live SDK-side
  //    only — the transcript above stored the user's raw text so the
  //    framing we layered on top doesn't echo back into the UI. Skill
  //    bodies (if the user mentioned `/skill-name` tokens) were
  //    parsed by the caller and arrive via `skillBodies`.
  onPhase("sending");
  try {
    if (options.firstTurn) {
      await options.firstTurn({ workspaceId, paneId, threadId: draft.threadId });
    } else await agentChatSendTurn(draft.provider, {
      thread_id: draft.threadId,
      text: applyAllPrefixes(
        exactSkillSelection?.text ?? text,
        normalizeChatModeForProvider(draft.provider, draft.mode),
        draft.provider === "acp" ? null : draft.effort,
        typeof skillBodies === "string" ? skillBodies : null,
        attachmentBlock,
        selectProviderCommands(draft.provider, cwd, draft.threadId)(useProviderCommandsStore.getState()).commands,
      ),
      display_text: text,
      skill_ids: exactSkillSelection?.skillIds ?? [],
      skill_text: exactSkillSelection?.text ?? null,
      include_plugins: actions.getIncludePlugins?.() ?? true,
      images,
      model_override: null,
      effort_override: draft.effort,
      permission_mode_override: draftTurnPermissionOverride(draft),
    });
  } catch (err) {
    const message = errorMessage(err);
    actions.removeUserMessageByNonce(draft.threadId, clientNonce);
    actions.markSendFailed(draft.draftId, message);
    return { success: false, error: message };
  }

  // 6. Activate the workspace so the sidebar and WorkspaceMain route
  //    to the live pane. Failure here is non-fatal: the workspace
  //    exists, its state will reconcile on the next app-state emit.
  try {
    if (!options.background) await activateWorkspace(workspaceId);
  } catch (err) {
    console.warn(
      "[materialize] activateWorkspace failed (non-fatal):",
      errorMessage(err),
    );
  }

  actions.markPromoted(draft.draftId, {
    workspaceId,
    paneId,
    threadId: draft.threadId,
  });

  return { success: true, workspaceId, paneId, threadId: draft.threadId };
}

/**
 * Promote a draft into a real workspace and launch the chosen preset.
 *
 * This is the commit-on-preset-click path: when the user clicks a
 * preset tile while a draft is active, the draft's composer text
 * remains available for manual entry, the draft's target
 * (home / project / existing) turns into a real workspace, and the
 * preset takes over that workspace's active surface.
 *
 * Dispatch depends on `preset.kind`:
 *   - `cli`      — delegate to the Rust `apply_preset` command, which
 *                  starts the terminal preset and keeps any unsent prompt
 *                  in the draft for manual entry.
 *   - `chat_agent` — create an `agent_chat` pane, start a session with
 *                  the draft's model/permission/etc., and send the
 *                  first turn. Same sequence `materializeAndSend` uses,
 *                  but triggered by the preset button rather than the
 *                  composer's Enter key.
 *
 * Failure policy matches `materializeAndSend`: workspace / pane
 * resources created by earlier steps are NOT rolled back. The user
 * can retry via the composer (draft persists with its text + preset
 * selection until `markPromoted` fires).
 */
export async function materializeWithPreset(
  draft: ChatDraft,
  preset: TerminalPreset,
  initialPrompt: string,
  actions: MaterializeActions,
  /** Concatenated skill bodies extracted from `initialPrompt` by the
   *  caller. `null` when the prompt mentions no skills. */
  skillBodies: string | ResolvedSkillSelection | null = null,
): Promise<MaterializeResult> {
  actions.markPromoting(draft.draftId);

  const hostId = draftHostId(draft);
  // A terminal preset spawns its PTY on this machine and can't reach a
  // device yet. Refuse rather than quietly running it here.
  if (hostId !== null && preset.kind !== "chat_agent") {
    const message =
      "Terminal presets can't run on a device yet. Send from the composer instead.";
    actions.markSendFailed(draft.draftId, message);
    return { success: false, error: message };
  }
  // Same refusal as the composer send: skills can't reach a device thread.
  if (preset.kind === "chat_agent" && sendsSkillsToDevice(draft, skillBodies)) {
    actions.markSendFailed(draft.draftId, DEVICE_SKILLS_UNSUPPORTED);
    return { success: false, error: DEVICE_SKILLS_UNSUPPORTED };
  }

  // 1. Resolve the target workspace. Same branching as
  //    `materializeAndSend`: device → created on the device; home →
  //    fresh workspace at $HOME with a message-derived title; project →
  //    create empty; existing → use as-is.
  let workspaceId: string;
  // The session's cwd on the device, when the workspace was created there.
  let hostCwd: string | null = null;
  try {
    if (hostId !== null) {
      const created = await createDraftWorkspaceOnHost(
        draft,
        hostId,
        initialPrompt,
      );
      workspaceId = created.workspaceId;
      if (!created.cwd) {
        throw new Error(
          "Timed out resolving the workspace on the device. Please try again.",
        );
      }
      hostCwd = created.cwd;
    } else {
      switch (draft.target.kind) {
        case "home": {
          const created = await createHomeRootedWorkspace(
            initialPrompt,
            preset.kind === "chat_agent" ? initialChatForDraft(draft) : undefined,
          );
          workspaceId = created;
          break;
        }
        case "project":
          workspaceId = await createProjectWorkspace(
            draft.target.projectPath,
            initialPrompt,
            preset.kind === "chat_agent" ? initialChatForDraft(draft) : undefined,
          );
          break;
        case "existing_workspace":
          workspaceId = draft.target.workspaceId;
          break;
      }
    }
  } catch (err) {
    const message = errorMessage(err);
    actions.markSendFailed(draft.draftId, message);
    return { success: false, error: message };
  }

  // 2. Activate the workspace up front so the preset's new pane /
  //    terminal lands on a visible surface. Non-fatal if this
  //    rejects; state will reconcile on the next app-state emit.
  try {
    await activateWorkspace(workspaceId);
  } catch (err) {
    console.warn(
      "[materialize] activateWorkspace failed (non-fatal):",
      errorMessage(err),
    );
  }

  const prompt = initialPrompt.trim();

  if (preset.kind === "chat_agent") {
    // ── ChatAgent dispatch ──
    // Mirrors the hot path of `materializeAndSend`, but keyed off the
    // preset rather than composer Enter. The Rust `apply_preset`
    // command explicitly rejects `ChatAgent` presets; all the work
    // happens here in the frontend.
    // `sourceCwd` is the draft's local location, which keys the composer's
    // provider commands; `cwd` is where the session runs.
    let sourceCwd: string;
    try {
      sourceCwd = await resolveCwdForTarget(draft);
    } catch (err) {
      const message = errorMessage(err);
      actions.markSendFailed(draft.draftId, message);
      return { success: false, error: message };
    }
    const cwd = hostCwd ?? sourceCwd;

    let exactSkills =
      skillBodies && typeof skillBodies === "object" ? skillBodies : null;
    // Skill rebinding lists skills on this machine, which can't see a
    // device's paths. A device thread carries no skills (refused above).
    if (exactSkills && actions.refreshSkillSelection && hostId === null) {
      try {
        exactSkills = await actions.refreshSkillSelection(exactSkills, cwd);
      } catch (err) {
        const message = errorMessage(err);
        actions.markSendFailed(draft.draftId, message);
        return { success: false, error: message };
      }
    }

    // Same intent-recording launch as `materializeAndSend`.
    let paneId: string;
    try {
      paneId = await launchAgentChatPane(
        workspaceId,
        draft.provider,
        cwd,
        null,
        draft.threadId,
      );
    } catch (err) {
      const message = errorMessage(err);
      actions.markSendFailed(draft.draftId, message);
      return { success: false, error: message };
    }

    // Record the partial materialisation so AgentChatPane can recover
    // it if start_session or send_turn fails below — from the pane's
    // already-bound branch, since the launch above binds it to
    // `draft.threadId`. See the matching call in `materializeAndSend`
    // for the full rationale.
    actions.markMaterialized(draft.draftId, {
      workspaceId,
      paneId,
      threadId: draft.threadId,
    });

    // Seed optimistic transcript only when there IS a first turn. A
    // preset click with an empty composer just opens an empty chat
    // pane — no message to echo. Either way we seed the slice's
    // session config from the draft so the picker gates open.
    actions.ensureThread(draft.threadId);
    seedSliceFromDraft(draft, actions);
    if (prompt.length > 0) {
      actions.appendUserMessage(draft.threadId, prompt);
    }

    try {
      await agentChatStartSession(paneId, draft.provider, {
        thread_id: draft.threadId,
        cwd,
        model: draft.model,
        resume_cursor: null,
        permission_mode: effectivePermissionMode(draft),
        effort: draft.effort,
        context_window: draft.contextWindow,
        service_tier: draft.serviceTier ?? "default",
        additional_directories: [],
        env: null,
      });
    } catch (err) {
      const message = errorMessage(err);
      actions.markSendFailed(draft.draftId, message);
      return { success: false, error: message };
    }

    if (prompt.length > 0) {
      try {
        await agentChatSendTurn(draft.provider, {
          thread_id: draft.threadId,
          text: applyAllPrefixes(
            exactSkills?.text ?? prompt,
            normalizeChatModeForProvider(draft.provider, draft.mode),
            draft.provider === "acp" ? null : draft.effort,
            typeof skillBodies === "string" ? skillBodies : null,
            null,
            selectProviderCommands(draft.provider, sourceCwd, draft.threadId)(useProviderCommandsStore.getState()).commands,
          ),
          display_text: prompt,
          skill_ids: exactSkills?.skillIds ?? [],
          skill_text: exactSkills?.text ?? null,
          include_plugins: actions.getIncludePlugins?.() ?? true,
          model_override: null,
          effort_override: draft.effort,
          permission_mode_override: draftTurnPermissionOverride(draft),
        });
      } catch (err) {
        const message = errorMessage(err);
        actions.markSendFailed(draft.draftId, message);
        return { success: false, error: message };
      }
    }

    actions.markPromoted(draft.draftId, {
      workspaceId,
      paneId,
      threadId: draft.threadId,
    });
    return {
      success: true,
      workspaceId,
      paneId,
      threadId: draft.threadId,
    };
  }

  // ── CLI dispatch ──
  // Empty workspaces have no terminal yet. Create one and pin the preset
  // to its tab so another selection cannot redirect the command.
  try {
    const tabId = await createTab(workspaceId, "terminal");
    await applyPreset(
      workspaceId,
      preset.id,
      "current_terminal",
      null,
      undefined,
      true,
      tabId,
    );
  } catch (err) {
    if (err instanceof PartialPresetLaunchError) {
      const tab = await focusConfirmedPresetTab(workspaceId, err.confirmedTabIds);
      // A confirmed write stays confirmed even if its tab closed or the
      // follow-up state read failed. Keep the draft's delivery notice so a
      // later visit cannot mistake this for an untouched, retryable prompt.
      if (prompt.length > 0) {
        actions.markManualPromptRequired(draft.draftId);
      } else if (tab.tabId) {
        actions.markPromoted(draft.draftId, {
          workspaceId,
          paneId: "cli-preset",
          threadId: draft.threadId,
        });
      } else {
        actions.markPromptRetained(draft.draftId);
      }
      return {
        success: true,
        workspaceId,
        paneId: "cli-preset",
        threadId: draft.threadId,
        ...(prompt.length > 0 ? { manualPromptRequired: true } : {}),
        ...(!tab.tabId ? { retainedDraft: true } : {}),
        partialPreset: {
          confirmedTabId: tab.tabId,
          confirmedCommands: err.confirmedCommands,
          openTabCount: tab.openTabCount,
          totalCommands: err.totalCommands,
        },
      };
    }
    const message = errorMessage(err);
    actions.markSendFailed(draft.draftId, message);
    return { success: false, error: message };
  }

  // A PTY command cannot safely carry an untrusted prompt when its
  // foreground shell may change before the write arrives. Keep the draft
  // visible in the sidebar with its original text for the user to copy.
  if (prompt.length > 0) {
    const commandDelivered = preset.commands.some((command) => command.trim());
    if (commandDelivered) actions.markManualPromptRequired(draft.draftId);
    else actions.markPromptRetained(draft.draftId);
    return {
      success: true,
      workspaceId,
      paneId: "cli-preset",
      threadId: draft.threadId,
      ...(commandDelivered ? { manualPromptRequired: true } : { retainedDraft: true }),
    };
  }

  // Empty-prompt CLI launches can retire the draft normally. CLI presets
  // do not give us a usable paneId or threadId from the frontend.
  actions.markPromoted(draft.draftId, {
    workspaceId,
    paneId: "cli-preset",
    threadId: draft.threadId,
  });
  return {
    success: true,
    workspaceId,
    paneId: "cli-preset",
    threadId: draft.threadId,
  };
}

/** Mirror the draft's session config onto the agent-chat slice for
 *  the draft's pre-minted thread id. Called by both materialize
 *  entry points before appending the optimistic user message so the
 *  pickers that gate on `slice.model` (Effort, ContextWindow) render
 *  when `AgentChatPane` mounts, and `sessionLaunchMode` is set to a
 *  non-null value the restart-detection can compare against.
 *
 *  All setters are idempotent slice mutations — calling them against
 *  a slice that already has these values is a no-op.
 *
 *  Plan-mode coupling: when `draft.mode === "plan"` the effective
 *  session permission_mode is forced to `"plan"` so the SDK boots
 *  with write operations locked off; the user's picker value is
 *  stashed on the slice (as `modePriorPermissionMode` via
 *  AgentChatPane's activation handler) so "remove pill" can restore
 *  it later. */
function seedSliceFromDraft(
  draft: ChatDraft,
  actions: MaterializeActions,
): void {
  const effectiveMode = effectivePermissionMode(draft);
  actions.setModel(draft.threadId, draft.model);
  if (effectiveMode !== null) {
    actions.setPermissionMode(draft.threadId, effectiveMode);
  }
  actions.setSessionLaunchMode(draft.threadId, effectiveMode);
  if (draft.effort) actions.setEffort(draft.threadId, draft.effort);
  if (draft.contextWindow) {
    actions.setContextWindow(draft.threadId, draft.contextWindow);
  }
  actions.setServiceTier(draft.threadId, draft.serviceTier ?? "default");
  actions.setMode(
    draft.threadId,
    normalizeChatModeForProvider(draft.provider, draft.mode),
  );
}

/** Resolve the permission_mode the SDK session should launch with.
 *  Plan and Ask both force `"plan"` so the SDK boots with write
 *  operations locked off (Plan because that's the contract; Ask
 *  because we want SDK-level read-only enforcement on top of the
 *  per-turn prompt wrapper that nudges the model away from
 *  ExitPlanMode). The picker is hidden behind the pill while either
 *  is active. Debug remains a state-only flip until Stage 6. */
export function effectivePermissionMode(draft: ChatDraft): string | null {
  const mode = normalizeChatModeForProvider(draft.provider, draft.mode);
  // Codex plans per turn (see `draftTurnPermissionOverride`), not per session.
  if ((mode === "plan" || mode === "ask") && draft.provider !== "codex") {
    return "plan";
  }
  return (
    draft.permissionMode ?? defaultPermissionModeForProvider(draft.provider)
  );
}

function draftTurnPermissionOverride(draft: ChatDraft): string | null {
  return codexTurnPermissionOverride(
    draft.provider,
    normalizeChatModeForProvider(draft.provider, draft.mode),
    effectivePermissionMode(draft),
  );
}

function initialChatForDraft(draft: ChatDraft): InitialChatPane {
  useProviderRuntimeIntent.getState().observe(draft.provider);
  return { provider: draft.provider, thread_id: draft.threadId };
}

/** The device a draft's first send creates its workspace on, or `null`
 *  for this machine. An existing workspace already lives wherever it
 *  lives, so the draft's device choice doesn't apply to it. */
export function draftHostId(draft: ChatDraft): number | null {
  return draft.hostId != null && draft.target.kind !== "existing_workspace"
    ? draft.hostId
    : null;
}

export const DEVICE_SKILLS_UNSUPPORTED =
  "Skills aren't available for threads on another device yet. Remove the skill from your message and try again.";

/** Whether the first turn would carry skills to a thread that runs on
 *  another device: one the send creates there, or an existing workspace
 *  that lives there. Skills resolve against files on this computer, so
 *  the backend rejects them for device threads. */
function sendsSkillsToDevice(
  draft: ChatDraft,
  skillBodies: string | ResolvedSkillSelection | null,
): boolean {
  const skillIds =
    skillBodies && typeof skillBodies === "object" ? skillBodies.skillIds : [];
  if (skillIds.length === 0) return false;
  if (draftHostId(draft) !== null) return true;
  if (draft.target.kind !== "existing_workspace") return false;
  const workspaceId = draft.target.workspaceId;
  return (
    useAppStore
      .getState()
      .appState?.workspaces.find((w) => w.workspace_id === workspaceId)
      ?.host_id != null
  );
}

/** Create a draft's workspace on device `hostId`, shared by the composer
 *  send and the preset launch so both build the same request.
 *
 *  The device clones the project from its git remote on first use and
 *  works in its own checkout (or a new worktree in it), so the session
 *  cwd is a path on the device — the backend returns it as the
 *  workspace's cwd. `cwd` is `null` when it never resolved; callers fail
 *  the launch rather than start a session somewhere else. */
async function createDraftWorkspaceOnHost(
  draft: ChatDraft,
  hostId: number,
  firstMessage: string,
  select?: boolean,
): Promise<{ workspaceId: string; cwd: string | null }> {
  const projectPath =
    draft.target.kind === "project" ? draft.target.projectPath : null;
  const newBranch = projectPath !== null && draft.checkoutMode === "worktree";
  const created = await createWorkspaceOnHost({
    hostId,
    projectPath,
    branch: newBranch
      ? await resolveWorktreeBranchName(
          projectPath,
          draft.worktreeName ?? "",
          firstMessage,
        )
      : null,
    newBranch,
    baseBranch: draft.baseBranch || null,
    initialChat: initialChatForDraft(draft),
    ...(select === false ? { select: false } : {}),
  });
  const workspaceId = created.workspaceId;
  const cwd = created.cwd ?? (await waitForWorkspaceCwd(workspaceId));
  // Title the workspace after the first message, like the local paths do.
  if (cwd) {
    if (projectPath) autoNameWorkspace(workspaceId, firstMessage);
    else await applyFirstMessageTitle(workspaceId, firstMessage);
  }
  return { workspaceId, cwd };
}

/** Create a fresh workspace rooted at the cached `$HOME`, then rename
 *  it to a title derived from the first message.
 *
 *  Throws if the `$HOME` cache isn't hydrated yet — caller converts
 *  that into a `markSendFailed` via the outer try/catch. Hydration
 *  happens at App mount, so in practice the cache is always ready by
 *  the time a user presses Enter.
 *
 *  The rename is best-effort: a failure here leaves the workspace
 *  with its default path-basename title (i.e. the basename of `$HOME`)
 *  rather than aborting the whole send. Matches the locked "no
 *  rollback on post-create failure" policy. */
async function createHomeRootedWorkspace(
  firstMessage: string,
  initialChat?: InitialChatPane,
  select?: boolean,
): Promise<string> {
  const homeDir = useAppStore.getState().homeDir;
  if (!homeDir) {
    throw new Error("Home directory not loaded yet");
  }
  const workspaceId = await createEmptyWorkspace(homeDir, {
    skipSetup: true,
    ...(initialChat ? { initialChat } : {}),
    ...(select !== undefined ? { select } : {}),
  });
  await applyFirstMessageTitle(workspaceId, firstMessage);
  return workspaceId;
}

/** Create a workspace on a project's EXISTING checkout (the default
 *  `checkoutMode === "current"`) and kick off its auto-naming.
 *
 *  Naming is fire-and-forget (see `autoNameWorkspace`) so workspace
 *  creation — and therefore the whole first send — is not blocked on it. */
async function createProjectWorkspace(
  projectPath: string,
  firstMessage: string,
  initialChat?: InitialChatPane,
  select?: boolean,
): Promise<string> {
  const opts = {
    ...(initialChat ? { initialChat } : {}),
    ...(select !== undefined ? { select } : {}),
  };
  const workspaceId = await createEmptyWorkspace(
    projectPath,
    initialChat || select !== undefined ? opts : undefined,
  );
  autoNameWorkspace(workspaceId, firstMessage);
  return workspaceId;
}

/** Give a workspace a human-readable title from its first message, in the
 *  background.
 *
 *  **Title, not branch.** The sidebar shows the title above the branch, so
 *  the two are generated separately, as T3 Code does: the branch stays a
 *  git slug (`fix-workflow-panel-ui`) and the title reads like a person
 *  wrote it ("Fix Workflow Panel Layout"). Worktree workspaces start out
 *  titled by their branch (`set_workspace_worktree`) and current-checkout
 *  ones by their directory; both count as unnamed and get replaced.
 *
 *  **Model.** `generateWorkspaceTitle` runs on the Utility agent — the same
 *  small model as branch names, commit messages, and summaries — so naming
 *  never spends a provider's default model. With no Utility model it
 *  returns `null` and the truncated message is used instead.
 *
 *  **Why fire-and-forget.** The utility CLI takes a few seconds (30s
 *  timeout). Awaiting it would put that on the critical path of a send
 *  that otherwise makes no extra backend calls. Instead the send proceeds
 *  immediately and the sidebar card re-titles itself a few seconds later —
 *  the same "the conversation names itself shortly after you send"
 *  behavior chat UIs use.
 *
 *  Never rejects — naming is cosmetic and must not surface as a send
 *  failure. */
export function autoNameWorkspace(
  workspaceId: string,
  firstMessage: string,
): void {
  void resolveAndApplyWorkspaceName(workspaceId, firstMessage)
    .catch((err) => {
      console.warn(
        "[materialize] workspace auto-name failed (non-fatal):",
        errorMessage(err),
      );
    });
}

async function resolveAndApplyWorkspaceName(
  workspaceId: string,
  firstMessage: string,
): Promise<void> {
  // An empty / whitespace-only message has nothing to name from — leave
  // the default title rather than blanking it.
  const fallback = deriveTitleFromFirstMessage(firstMessage);
  if (!fallback) return;

  // `generate_workspace_title` returns `null` for every failure (no
  // Utility model, bad output, timeout); this catch only covers the IPC
  // itself failing. Either way the truncated message beats leaving the
  // backend default.
  let title: string;
  try {
    title =
      (await generateWorkspaceTitle(firstMessage, utilitySelectionFromStores()))?.trim() ||
      fallback;
  } catch (err) {
    console.warn(
      "[materialize] generateWorkspaceTitle failed, naming from message text:",
      errorMessage(err),
    );
    title = fallback;
  }

  // Re-read the title HERE, not at call time: we just spent seconds in
  // the AI call, and on the pane path the workspace may have existed for
  // days. Only a workspace still wearing a backend-assigned title gets
  // renamed — a name the user chose is never clobbered. A workspace
  // missing from the store is one we just created whose
  // `app-state-changed` hasn't landed yet, so absence is not evidence of
  // a user-chosen name and naming proceeds.
  const current = currentWorkspace(workspaceId);
  if (
    current &&
    !isDefaultWorkspaceTitle(current.title, current.dirPath, current.branch)
  ) {
    return;
  }

  await renameWorkspace(workspaceId, title).catch((err) => {
    console.warn(
      "[materialize] title rename failed (non-fatal):",
      errorMessage(err),
    );
  });
}

/** Current title, directory, and branch of `workspaceId` per the app
 *  store, or `null` when the store has no such workspace (not yet
 *  hydrated, or already closed). All three are needed because a
 *  backend-assigned title can BE the directory or branch name — see
 *  `isDefaultWorkspaceTitle`. */
function currentWorkspace(
  workspaceId: string,
): { title: string; dirPath: string | null; branch: string | null } | null {
  const appState = useAppStore.getState().appState;
  if (!appState) return null;
  const ws = appState.workspaces.find((w) => w.workspace_id === workspaceId);
  if (!ws) return null;
  return {
    title: ws.title,
    dirPath: ws.project_root ?? ws.cwd ?? null,
    branch: ws.git_branch,
  };
}

/** Best-effort "label this workspace with the first message" rename.
 *
 *  The Home path's naming, kept separate from `autoNameWorkspace`: a
 *  home-rooted workspace is not a project checkout, and its titles have
 *  always stayed message-derived.
 *
 *  Never throws: a rename failure leaves the workspace with its
 *  backend-default title rather than aborting a send that has already
 *  created real resources. Matches the locked "no rollback on
 *  post-create failure" policy. An empty/whitespace-only message
 *  derives `null` and is skipped entirely. */
async function applyFirstMessageTitle(
  workspaceId: string,
  firstMessage: string,
): Promise<void> {
  const title = deriveTitleFromFirstMessage(firstMessage);
  if (!title) return;
  await renameWorkspace(workspaceId, title).catch((err) => {
    console.warn(
      "[materialize] title rename failed (non-fatal):",
      errorMessage(err),
    );
  });
}

/** Branch name for a deferred worktree, local or on a device.
 *
 *  Naming order matches the design's "like the CLI does" promise:
 *   1. The user's typed name (trimmed), if non-empty — used verbatim.
 *   2. Otherwise `generateBranchName(firstMessage, projectPath)` on the
 *      Utility agent's model. Any failure (network, no API key, empty
 *      result) falls through to (3) rather than aborting the send.
 *   3. `generateRandomBranchName(projectPath)` — the existing
 *      adjective-noun random-name fallback. */
export async function resolveWorktreeBranchName(
  projectPath: string,
  worktreeName: string,
  firstMessage: string,
): Promise<string> {
  const typed = worktreeName.trim();
  if (typed) return typed;
  let name = "";
  try {
    name = (
      await generateBranchName(firstMessage, projectPath, utilitySelectionFromStores())
    ).trim();
  } catch (err) {
    console.warn(
      "[materialize] generateBranchName failed, falling back to a random name:",
      errorMessage(err),
    );
  }
  return name || (await generateRandomBranchName(projectPath));
}

/** Thread Scope redesign — create the sibling worktree a `"worktree"`
 *  checkout mode defers to submit time, named by
 *  `resolveWorktreeBranchName`.
 *
 *  Errors from `createWorktreeWorkspace` itself propagate to the
 *  caller's try/catch — no local handling needed here.
 *
 *  Exported because BOTH first-send surfaces share it: the draft
 *  surface (via `materializeAndSend` above) and `AgentChatPane`'s
 *  empty-state deferred-worktree submit path. */
export async function createDeferredWorktree(
  projectPath: string,
  worktreeName: string,
  baseBranch: string,
  firstMessage: string,
  initialChat?: InitialChatPane,
  select?: boolean,
): Promise<WorkspaceCreateResult> {
  const name = await resolveWorktreeBranchName(
    projectPath,
    worktreeName,
    firstMessage,
  );
  // Returns `{ workspaceId, cwd }`: `cwd` is non-null when the backend
  // carries it (letting first-send callers skip `waitForWorkspaceCwd`),
  // null on older backends (callers fall back to the poll).
  const created = await createWorktreeWorkspaceResult(
    projectPath,
    name,
    true,
    // "empty" layout — no terminal/PTY surfaces; the caller attaches
    // the chat pane afterward (materialize step 2).
    "empty",
    baseBranch || null,
    null,
    null,
    null,
    null,
    initialChat,
    ...(select !== undefined ? [select] : []),
  );
  // An adopted workspace already existed and keeps whatever it is called.
  if (!created.adopted) autoNameWorkspace(created.workspaceId, firstMessage);
  return created;
}

/** Resolve the cwd a fresh session / terminal should launch under.
 *  Extracted so both the chat-agent and (future) CLI paths can share
 *  it without duplicating the target-switch. */
async function resolveCwdForTarget(draft: ChatDraft): Promise<string> {
  switch (draft.target.kind) {
    case "home":
      return await getHomeDir();
    case "project":
      return draft.target.projectPath;
    case "existing_workspace":
      // No cheap way to resolve a workspace's cwd from here without
      // pulling the app-store in. The frontend callers that construct
      // an existing_workspace target also know the cwd, so for now
      // the only path that produces one comes from DraftChatSurface,
      // which resolves it before calling materializeAndSend — if a
      // future picker wires existing_workspace through the preset
      // path, extend this branch to take cwd as a parameter.
      throw new Error(
        "existing_workspace target is not supported by the preset path yet",
      );
  }
}

/**
 * Human-readable text for a failure on the materialize path.
 *
 * Everything here funnels into `markSendFailed` → `draft.lastSendError`,
 * which the draft composer renders verbatim, so a provider command's
 * rejection must not reach it as raw `SerializableProviderError` JSON —
 * `{"kind":"not_installed","provider":"claude",…}` is not an error
 * message. `formatProviderError` turns that into the same sentence the
 * toast shows and passes anything else (plain strings, workspace-layer
 * messages) straight through, so it is safe to apply to every failure
 * and idempotent if applied twice.
 */
function errorMessage(err: unknown): string {
  if (err instanceof Error) return formatProviderError(err.message);
  if (typeof err === "string") return formatProviderError(err);
  try {
    return formatProviderError(JSON.stringify(err));
  } catch {
    return "Unknown error";
  }
}
