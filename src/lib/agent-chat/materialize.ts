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
  turnPermissionOverride,
  normalizeChatModeForProvider,
} from "./mode-compatibility";
import { formatProviderError } from "./provider-error";
import type { UserMessageImage } from "./types";
import type { ResolvedSkillSelection } from "./skill-tokens";
import { waitForWorkspaceCwd } from "./wait-for-workspace-cwd";

export interface MaterializeActions {
  markPromoting: (id: DraftId) => void;
  markMaterialized: (
    id: DraftId,
    materializedTo: NonNullable<ChatDraft["materializedTo"]>,
  ) => void;
  markPromoted: (
    id: DraftId,
    promotedTo: NonNullable<ChatDraft["promotedTo"]>,
  ) => void;
  markSendFailed: (id: DraftId, error: string) => void;
  markManualPromptRequired: (id: DraftId) => void;
  markPromptRetained: (id: DraftId) => void;
  ensureThread: (threadId: string) => void;
  appendUserMessage: (
    threadId: string,
    text: string,
    clientNonce?: string,
    images?: UserMessageImage[],
  ) => void;
  removeUserMessageByNonce: (threadId: string, clientNonce: string) => void;
  setModel: (threadId: string, model: string | null) => void;
  setPermissionMode: (threadId: string, mode: string) => void;
  setSessionLaunchMode: (threadId: string, mode: string | null) => void;
  setEffort: (threadId: string, effort: string | null) => void;
  setContextWindow: (threadId: string, contextWindow: string | null) => void;
  setServiceTier: (threadId: string, serviceTier: string) => void;
  setMode: (threadId: string, mode: ChatMode) => void;
  refreshSkillSelection?: (
    selection: ResolvedSkillSelection,
    effectiveCwd: string,
  ) => Promise<ResolvedSkillSelection>;
  getIncludePlugins?: () => boolean;
}

export type MaterializeResult =
  | {
      success: true;
      workspaceId: string;
      paneId: string;
      threadId: string;
      manualPromptRequired?: boolean;
      retainedDraft?: boolean;
      partialPreset?: {
        confirmedTabId: string | null;
        confirmedCommands: number;
        openTabCount: number | null;
        totalCommands: number;
      };
    }
  | { success: false; error: string };

export type MaterializePhase =
  | "creating-on-host"
  | "creating-worktree"
  | "creating-workspace"
  | "starting-session"
  | "sending";

export async function materializeAndSend(
  draft: ChatDraft,
  text: string,
  cwd: string,
  actions: MaterializeActions,
  skillBodies: string | ResolvedSkillSelection | null = null,
  attachmentBlock: string | null = null,
  images: Array<{ path: string; media_type: string }> = [],
  imageDisplaySources: UserMessageImage[] = [],
  worktreeProjectPath: string | null = null,
  onPhase: (phase: MaterializePhase) => void = () => {},
  options: {
    background?: boolean;
    firstTurn?: (target: { workspaceId: string; paneId: string; threadId: string }) => Promise<void>;
  } = {},
): Promise<MaterializeResult> {
  actions.markPromoting(draft.draftId);

  if (sendsSkillsToDevice(draft, skillBodies)) {
    actions.markSendFailed(draft.draftId, DEVICE_SKILLS_UNSUPPORTED);
    return { success: false, error: DEVICE_SKILLS_UNSUPPORTED };
  }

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

  let paneId: string;
  try {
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

  actions.markMaterialized(draft.draftId, {
    workspaceId,
    paneId,
    threadId: draft.threadId,
  });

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

export async function materializeWithPreset(
  draft: ChatDraft,
  preset: TerminalPreset,
  initialPrompt: string,
  actions: MaterializeActions,
  skillBodies: string | ResolvedSkillSelection | null = null,
): Promise<MaterializeResult> {
  actions.markPromoting(draft.draftId);

  const hostId = draftHostId(draft);
  if (hostId !== null && preset.kind !== "chat_agent") {
    const message =
      "Terminal presets can't run on a device yet. Send from the composer instead.";
    actions.markSendFailed(draft.draftId, message);
    return { success: false, error: message };
  }
  if (preset.kind === "chat_agent" && sendsSkillsToDevice(draft, skillBodies)) {
    actions.markSendFailed(draft.draftId, DEVICE_SKILLS_UNSUPPORTED);
    return { success: false, error: DEVICE_SKILLS_UNSUPPORTED };
  }

  let workspaceId: string;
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
    if (exactSkills && actions.refreshSkillSelection && hostId === null) {
      try {
        exactSkills = await actions.refreshSkillSelection(exactSkills, cwd);
      } catch (err) {
        const message = errorMessage(err);
        actions.markSendFailed(draft.draftId, message);
        return { success: false, error: message };
      }
    }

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

    actions.markMaterialized(draft.draftId, {
      workspaceId,
      paneId,
      threadId: draft.threadId,
    });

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

export function effectivePermissionMode(draft: ChatDraft): string | null {
  const mode = normalizeChatModeForProvider(draft.provider, draft.mode);
  if (mode === "plan" && draft.provider !== "codex") {
    return "plan";
  }
  return (
    draft.permissionMode ?? defaultPermissionModeForProvider(draft.provider)
  );
}

function draftTurnPermissionOverride(draft: ChatDraft): string | null {
  return turnPermissionOverride(
    draft.provider,
    normalizeChatModeForProvider(draft.provider, draft.mode),
    effectivePermissionMode(draft),
  );
}

function initialChatForDraft(draft: ChatDraft): InitialChatPane {
  useProviderRuntimeIntent.getState().observe(draft.provider);
  return { provider: draft.provider, thread_id: draft.threadId };
}

export function draftHostId(draft: ChatDraft): number | null {
  return draft.hostId != null && draft.target.kind !== "existing_workspace"
    ? draft.hostId
    : null;
}

export const DEVICE_SKILLS_UNSUPPORTED =
  "Skills aren't available for threads on another device yet. Remove the skill from your message and try again.";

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
  if (cwd) {
    if (projectPath) autoNameWorkspace(workspaceId, firstMessage);
    else await applyFirstMessageTitle(workspaceId, firstMessage);
  }
  return { workspaceId, cwd };
}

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
  const fallback = deriveTitleFromFirstMessage(firstMessage);
  if (!fallback) return;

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
  const created = await createWorktreeWorkspaceResult(
    projectPath,
    name,
    true,
    "empty",
    baseBranch || null,
    null,
    null,
    null,
    null,
    initialChat,
    ...(select !== undefined ? [select] : []),
  );
  if (!created.adopted) autoNameWorkspace(created.workspaceId, firstMessage);
  return created;
}

async function resolveCwdForTarget(draft: ChatDraft): Promise<string> {
  switch (draft.target.kind) {
    case "home":
      return await getHomeDir();
    case "project":
      return draft.target.projectPath;
    case "existing_workspace":
      throw new Error(
        "existing_workspace target is not supported by the preset path yet",
      );
  }
}

function errorMessage(err: unknown): string {
  if (err instanceof Error) return formatProviderError(err.message);
  if (typeof err === "string") return formatProviderError(err);
  try {
    return formatProviderError(JSON.stringify(err));
  } catch {
    return "Unknown error";
  }
}
