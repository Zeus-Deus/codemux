import { resolveServiceTier } from "@/lib/agent-chat/model-resolution";
import { selectProviderCommands, useProviderCommandsStore } from "@/stores/provider-commands-store";
import { parseMessageDelivery } from "@/lib/agent-chat/message-delivery";
import { parseWorkflowCommand } from "@/lib/workflows/workflow-settings";
import { parseBtwCommand } from "@/lib/agent-chat/side-chat";
import { launchChatWorkflow } from "@/components/workflows/launch-chat-workflow";
import { workflowAttachmentProblem } from "@/lib/workflows/workflow-attachments";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ChevronDown, Folder, Home } from "lucide-react";
import { useAttachSessionHandoff } from "@/hooks/use-attach-session-handoff";
import {
  buildAttachmentBlock,
  buildFileResolvedContent,
  buildFolderResolvedContent,
  buildImageDisplaySources,
  buildImageRefs,
  buildIssueResolvedContent,
  buildPrResolvedContent,
  imageAttachmentIds,
  unstagedImageAttachments,
} from "@/lib/agent-chat/attachment-block";
import { activeAttachments } from "@/lib/agent-chat/attachment-tokens";
import {
  awaitImageStaging,
  beginImageStaging,
  discardStagedImage,
} from "@/lib/agent-chat/image-staging";
import {
  materializeAndSend,
  type MaterializePhase,
} from "@/lib/agent-chat/materialize";
import {
  isChatModeSupported,
  normalizeChatModeForProvider,
} from "@/lib/agent-chat/mode-compatibility";
import type { UserMessageImage, UserMessageItem } from "@/lib/agent-chat/types";
import {
  resolveSkillSelection,
  skillsForProvider,
} from "@/lib/agent-chat/skill-tokens";
import { refreshSkillSelectionForCwd } from "@/lib/agent-chat/skill-selection-refresh";
import { hasUltrathinkInBodyText } from "@/lib/agent-chat/ultrathink";
import { basename } from "@/lib/path";
import { metadataFromSessionContext } from "@/lib/agent-chat/session-handoff";
import { utilitySelectionFromStores } from "@/lib/utility-agent";
import { toast } from "@/lib/toast";
import { COPY_FAILED_MESSAGE, copyToClipboard } from "@/lib/clipboard";
import { markPaneReady } from "@/lib/perf/interaction-trace";
import { useAgentChatStore, type Attachment } from "@/stores/agent-chat-store";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { selectActiveSkills, useSkillsStore } from "@/stores/skills-store";
import {
  selectActiveDraft,
  useChatDraftStore,
  type ChatDraft,
} from "@/stores/chat-draft-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useHostsStore } from "@/stores/hosts-store";
import {
  refreshProviderCapabilitiesForIntent,
  selectModel,
} from "@/stores/provider-capabilities-store";
import { selectedAcpCatalog, useCustomAcp } from "@/stores/custom-acp-store";
import { capabilityDefaults } from "@/lib/agent-chat/capability-defaults";
import {
  getGithubIssueByPath,
  getGithubPrByPath,
  getGithubPrDiffByPath,
  agentChatGetSessionContext,
  primeChatMcp,
  readFileForAttachment,
  readFolderForAttachment,
} from "@/tauri/commands";
import { fetchProviderAuth } from "@/lib/provider-auth";
import type {
  FileMatch,
  FolderMatch,
  GitHubIssue,
  PullRequestInfo,
} from "@/tauri/types";

import { ChatHomeLanding } from "./ChatHomeLanding";
import { useFirstRun, useFirstRunAgents } from "./first-run-agents";
import { useNativeCapabilities } from "./use-native-capabilities";
import { SCOPE_TRIGGER } from "./pickers/RunContextControl";
import { useDraftComposerFocusStore } from "@/stores/draft-composer-focus-store";
import { ProviderStatusNotice } from "./ProviderStatusNotice";
import { ProviderUpdateNotice } from "./ProviderUpdateNotice";
import { formatProviderError } from "@/lib/agent-chat/provider-error";
import { startsOnSignedInAccount } from "@/stores/provider-accounts-store";
import {
  healthBlocksSend,
  useProviderHealth,
} from "@/stores/provider-health-store";
import { Composer } from "./Composer";
import { UserMessage } from "./UserMessage";
import type { ActivePillMode } from "./pickers/ModeTab";
import { ProjectScopePopover } from "./pickers/ProjectScopePopover";
import { ThreadScopeRow } from "./pickers/ThreadScopeRow";
import { cn } from "@/lib/utils";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { isTouchScreen } from "@/lib/focus-return";

import { CHAT_COLUMN } from "./chat-column";
import { randomUUID } from "@/lib/uuid";
import { PanelHeader } from "@/components/ui/panel-header";
import { StatusSymbol } from "@/components/ui/status-indicator";

const CLEAR_AFTER_PROMOTION_MS = 5000;

const EMPTY_ATTACHMENTS: Attachment[] = [];

export function DraftChatSurface() {
  const draft = useChatDraftStore(selectActiveDraft);
  const [focusDraftId, setFocusDraftId] = useState<string | null>(null);
  useEffect(() => {
    if (focusDraftId === draft?.draftId) setFocusDraftId(null);
  }, [draft?.draftId, focusDraftId]);
  if (!draft) return null;
  return (
    <DraftChatSurfaceInner
      key={draft.draftId}
      draft={draft}
      focusOnMount={focusDraftId === draft.draftId}
      onBackgroundStarted={setFocusDraftId}
    />
  );
}

function pulseComposerCard(card: HTMLElement): void {
  if (typeof card.animate !== "function") return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  card.animate(
    [
      { outline: "2px solid color-mix(in oklab, var(--ring) 60%, transparent)", outlineOffset: "2px" },
      { outline: "2px solid transparent", outlineOffset: "2px" },
    ],
    { duration: 300, easing: "ease-out" },
  );
}

function DraftChatSurfaceInner({
  draft,
  focusOnMount,
  onBackgroundStarted,
}: {
  draft: ChatDraft;
  focusOnMount: boolean;
  onBackgroundStarted: (draftId: string) => void;
}) {
  const nativeCapabilities = useNativeCapabilities(draft.provider, draft.threadId).caps;
  const acpCatalog = useCustomAcp(s => selectedAcpCatalog(s, draft.threadId));
  const capabilities = draft.provider === "acp" ? acpCatalog?.capabilities ?? null : nativeCapabilities;
  const activeModel = draft.provider === "acp" ? capabilities?.models.find(m => m.id === draft.model) ?? null : selectModel(capabilities, draft.model);
  const effortLabelMap = capabilities?.effort_label_map ?? {};
  const permissionModes = capabilities?.permission_modes ?? null;

  const updateDraftInput = useChatDraftStore((s) => s.updateDraftInput);
  const updateDraftConfig = useChatDraftStore((s) => s.updateDraftConfig);
  useEffect(() => {
    if (!activeModel || draft.promoting) return;
    const resolved = resolveServiceTier(activeModel, draft.serviceTier);
    if (resolved !== (draft.serviceTier ?? "default")) {
      updateDraftConfig(draft.draftId, { serviceTier: resolved }, { automatic: true });
    }
  }, [activeModel, draft.draftId, draft.serviceTier, draft.promoting, updateDraftConfig]);

  const updateDraftTarget = useChatDraftStore((s) => s.updateDraftTarget);
  const setActiveDraft = useChatDraftStore((s) => s.setActiveDraft);
  const clearDraft = useChatDraftStore((s) => s.clearDraft);
  const normalizedMode = normalizeChatModeForProvider(
    draft.provider,
    draft.mode,
  );

  useEffect(() => {
    if (normalizedMode !== draft.mode) {
      updateDraftConfig(draft.draftId, { mode: normalizedMode }, { automatic: true });
    }
  }, [draft.draftId, draft.mode, normalizedMode, updateDraftConfig]);

  const stagedAttachments = useAgentChatStore(
    (s) => s.threads[draft.threadId]?.stagedAttachments ?? EMPTY_ATTACHMENTS,
  );
  const addStagedAttachment = useAgentChatStore((s) => s.addStagedAttachment);
  const updateStagedAttachment = useAgentChatStore(
    (s) => s.updateStagedAttachment,
  );
  const removeStagedAttachment = useAgentChatStore(
    (s) => s.removeStagedAttachment,
  );
  const clearStagedAttachments = useAgentChatStore(
    (s) => s.clearStagedAttachments,
  );

  // Home directory is hydrated once at App mount into useAppStore.
  // Reading it from there (rather than re-fetching via a local Tauri
  // roundtrip on every DraftChatSurface mount) closes a race where
  // the user hit Send before the roundtrip resolved: the seed effect
  // below would still be blocked on its gate, `draft.target.kind`
  // stayed on "home", and materializeAndSend went down the
  // `createHomeRootedWorkspace` path — minting a duplicate workspace
  // instead of reusing the active sidebar workspace.
  const appHomeDir = useAppStore((s) => s.homeDir);

  const existingWorkspaceHostId = useAppStore((s) => {
    if (draft.target.kind !== "existing_workspace") return null;
    const wsId = draft.target.workspaceId;
    return (
      s.appState?.workspaces.find((w) => w.workspace_id === wsId)?.host_id ??
      null
    );
  });
  const threadHostId =
    draft.target.kind === "existing_workspace"
      ? existingWorkspaceHostId
      : (draft.hostId ?? null);

  const hosts = useHostsStore((s) => s.hosts);
  const hostsUsable = useHostsStore(
    (s) => s.loaded && !s.loading && s.error === null,
  );
  useEffect(() => {
    if (draft.hostId == null || !hostsUsable) return;
    if (!hosts.some((h) => h.id === draft.hostId)) {
      updateDraftConfig(draft.draftId, { hostId: null });
    }
  }, [draft.draftId, draft.hostId, hosts, hostsUsable, updateDraftConfig]);

  const existingWorkspaceCwd = useAppStore((s) => {
    if (draft.target.kind !== "existing_workspace") return null;
    const wsId = draft.target.workspaceId;
    return (
      s.appState?.workspaces.find((w) => w.workspace_id === wsId)?.cwd ?? null
    );
  });

  // Identity + project path of the currently active sidebar workspace.
  // Split into two primitive selectors (instead of a single object
  // selector) so Zustand's default Object.is equality doesn't see a
  // fresh reference every render and retrigger the seed effect in an
  // infinite loop. Used to seed a home draft's target when the user
  // lands on Home while a project workspace is active, so the composer
  // mirrors the sidebar context instead of sitting on "Select project."
  // We seed to `existing_workspace` (not `project`) because the user's
  // intent is "send into the active workspace I'm looking at," not
  // "spawn a new worktree for this project" — the latter would double
  // the workspace on submit.
  const activeSidebarWorkspaceId = useAppStore((s) => {
    const st = s.appState;
    if (!st || !selectActiveWorkspaceId(s)) return null;
    const ws = st.workspaces.find(
      (w) => w.workspace_id === selectActiveWorkspaceId(s),
    );
    return ws ? ws.workspace_id : null;
  });
  const activeSidebarProjectPath = useAppStore((s) => {
    const st = s.appState;
    if (!st || !selectActiveWorkspaceId(s)) return null;
    const ws = st.workspaces.find(
      (w) => w.workspace_id === selectActiveWorkspaceId(s),
    );
    return ws ? (ws.project_root ?? ws.cwd ?? null) : null;
  });

  useEffect(() => {
    if (draft.lockedToHome) return;
    if (draft.hostId != null) return;
    if (draft.target.kind !== "home") return;
    if (appHomeDir === null) return;
    if (!activeSidebarWorkspaceId || !activeSidebarProjectPath) return;
    if (activeSidebarProjectPath === appHomeDir) return;
    updateDraftTarget(draft.draftId, {
      kind: "existing_workspace",
      workspaceId: activeSidebarWorkspaceId,
    });
  }, [
    draft.lockedToHome,
    draft.hostId,
    draft.target.kind,
    draft.draftId,
    activeSidebarWorkspaceId,
    activeSidebarProjectPath,
    appHomeDir,
    updateDraftTarget,
  ]);

  const existingWorkspaceProjectRoot = useAppStore((s) => {
    if (draft.target.kind !== "existing_workspace") return null;
    const wsId = draft.target.workspaceId;
    const ws = s.appState?.workspaces.find((w) => w.workspace_id === wsId);
    return ws?.project_root ?? ws?.cwd ?? null;
  });

  const existingWorkspaceProviderKind = useAppStore((s) => {
    if (draft.target.kind !== "existing_workspace") return null;
    const wsId = draft.target.workspaceId;
    return (
      s.appState?.workspaces.find((w) => w.workspace_id === wsId)
        ?.provider_kind ?? null
    );
  });

  const scopeProjectPath = useMemo(() => {
    switch (draft.target.kind) {
      case "home":
        return null;
      case "project":
        return draft.target.projectPath;
      case "existing_workspace":
        return existingWorkspaceProjectRoot;
    }
  }, [draft.target, existingWorkspaceProjectRoot]);

  const displayCwd = useMemo(() => {
    switch (draft.target.kind) {
      case "home":
        return appHomeDir;
      case "project":
        return draft.target.projectPath;
      case "existing_workspace":
        return existingWorkspaceCwd;
    }
  }, [draft.target, existingWorkspaceCwd, appHomeDir]);

  const sessionWorkspaceId =
    draft.target.kind === "existing_workspace"
      ? draft.target.workspaceId
      : null;
  const agentChatEnabled = useFeatureFlags((state) => state.enableAgentChat);
  const targetAttachOnly = useAppStore((state) =>
    draft.target.kind === "existing_workspace"
      ? !!state.appState?.workspaces.find((workspace) => workspace.workspace_id === sessionWorkspaceId)?.attach_only
      : false,
  );
  const draftWorkflowsAvailable = agentChatEnabled && threadHostId === null && !targetAttachOnly && !isRemoteClient();

  const sendInFlightRef = useRef(false);

  const readinessErrorRef = useRef<string | null>(null);
  const providerBlocksSend = useProviderHealth((s) =>
    healthBlocksSend(s.slots[draft.provider].report),
  );
  useEffect(() => {
    const blockedWith = readinessErrorRef.current;
    if (providerBlocksSend || blockedWith === null) return;
    readinessErrorRef.current = null;
    if (draft.lastSendError === blockedWith) {
      useChatDraftStore.getState().clearSendError(draft.draftId);
    }
  }, [providerBlocksSend, draft.draftId, draft.lastSendError]);

  const [pending, setPending] = useState<DraftPendingState | null>(null);
  const firstRun = useFirstRun();
  const firstRunAgents = useFirstRunAgents(false);
  const connectAgentShown = !pending && threadHostId === null && firstRun &&
    !isRemoteClient() && firstRunAgents.needsAgent;
  const [focusComposerAfterSubmit, setFocusComposerAfterSubmit] =
    useState(false);

  useEffect(() => {
    void primeChatMcp().catch(() => {});
  }, []);

  useEffect(() => {
    markPaneReady("agent-chat", { target: sessionWorkspaceId ?? undefined });
  }, [sessionWorkspaceId]);

  const handleSubmit = useCallback((background = false) => {
    if (sendInFlightRef.current) return;
    const state = useChatDraftStore.getState();
    let currentDraft = state.draftsById[draft.draftId];
    if (!currentDraft) return;
    if (currentDraft.promoting) return;
    const text = parseMessageDelivery(currentDraft.inputDraft).text;
    if (!text) return;
    if (parseBtwCommand(text)) {
      toast.info("Start the chat first", {
        description: "Side questions fork the chat's session, so send a message before asking one.",
      });
      return;
    }
    const workflowCommand = parseWorkflowCommand(text);
    if (currentDraft.importedHistoryThreadId && workflowCommand) {
      toast.error("Send a chat message to continue with the imported history.");
      return;
    }
    if (workflowCommand && !workflowCommand.goal) {
      toast.error("Add a goal after /workflow", { description: "For example: /workflow review the auth module for security issues" });
      return;
    }

    if (
      !currentDraft.lockedToHome &&
      currentDraft.hostId == null &&
      currentDraft.target.kind === "home" &&
      activeSidebarWorkspaceId !== null &&
      activeSidebarProjectPath !== null &&
      appHomeDir !== null &&
      activeSidebarProjectPath !== appHomeDir
    ) {
      state.updateDraftTarget(currentDraft.draftId, {
        kind: "existing_workspace",
        workspaceId: activeSidebarWorkspaceId,
      });
      const refreshed =
        useChatDraftStore.getState().draftsById[currentDraft.draftId];
      if (refreshed) currentDraft = refreshed;
    }

    let sendDraft = currentDraft;
    if (
      currentDraft.target.kind === "existing_workspace" &&
      currentDraft.checkoutMode === "worktree"
    ) {
      const wsId = currentDraft.target.workspaceId;
      const ws = useAppStore
        .getState()
        .appState?.workspaces.find((w) => w.workspace_id === wsId);
      if (ws?.host_id != null) {
        sendDraft =
          ws.project_root && ws.project_root !== appHomeDir
            ? {
                ...currentDraft,
                target: { kind: "project", projectPath: ws.project_root },
                hostId: ws.host_id,
              }
            :
              { ...currentDraft, checkoutMode: "current" };
      }
    }

    const cwdForSession = (() => {
      switch (currentDraft.target.kind) {
        case "home":
          return appHomeDir;
        case "project":
          return currentDraft.target.projectPath;
        case "existing_workspace":
          return existingWorkspaceCwd;
      }
    })();

    if (!cwdForSession) {
      toast.error("Unable to resolve working directory for this chat.");
      return;
    }

    sendInFlightRef.current = true;
    if (!background) setFocusComposerAfterSubmit(true);
    const chat = useAgentChatStore.getState();
    const sourceSkills = skillsForProvider(
      selectActiveSkills(useSkillsStore.getState(), cwdForSession),
      currentDraft.provider,
    );
    const skillSelection = resolveSkillSelection(text, sourceSkills, selectProviderCommands(currentDraft.provider, cwdForSession, currentDraft.threadId)(useProviderCommandsStore.getState()).commands);
    const liveSlice =
      useAgentChatStore.getState().threads[currentDraft.threadId];
    const liveAttachments = liveSlice?.stagedAttachments ?? [];
    const imageDisplaySources = buildImageDisplaySources(liveAttachments);

    const worktreeProjectPath =
      sendDraft.checkoutMode === "worktree"
        ? sendDraft.target.kind === "project"
          ? sendDraft.target.projectPath
          : sendDraft.target.kind === "existing_workspace"
            ? existingWorkspaceProjectRoot
            : null
        : null;

    const finalDraft = currentDraft;
    const sendTarget = sendDraft.target;
    const executionHostId =
      sendTarget.kind === "existing_workspace"
        ? (useAppStore.getState().appState?.workspaces.find(
            (workspace) => workspace.workspace_id === sendTarget.workspaceId,
          )?.host_id ?? null)
        : (sendDraft.hostId ?? null);
    const sendHostId =
      sendDraft.target.kind !== "existing_workspace"
        ? (sendDraft.hostId ?? null)
        : null;
    if (workflowCommand) {
      const attachOnly = sendTarget.kind === "existing_workspace"
        && !!useAppStore.getState().appState?.workspaces.find((workspace) => workspace.workspace_id === sendTarget.workspaceId)?.attach_only;
      if (executionHostId !== null || attachOnly || isRemoteClient()) {
        toast.error("Workflows need a local workspace", { description: "Pick a project on this machine to run a workflow." });
        sendInFlightRef.current = false;
        return;
      }
      if (liveAttachments.some((attachment) => attachment.kind === "image")) {
        toast.error("Workflows can't use images yet", { description: "Remove the image, or send it as a normal message." });
        sendInFlightRef.current = false;
        return;
      }
    }
    if (background) {
      state.markPromoting(finalDraft.draftId);
    } else {
      setPending({
        text,
        images: imageDisplaySources,
        phase: "checking-provider",
        deviceName:
          sendHostId !== null
            ? (useHostsStore.getState().hosts.find((h) => h.id === sendHostId)
                ?.name ?? null)
            : null,
      });
    }
    updateDraftInput(finalDraft.draftId, "");
    if (background) {
      const nextDraft = state.getOrCreateHomeDraft({ lockedToHome: true });
      onBackgroundStarted(nextDraft.draftId);
      setActiveDraft(nextDraft.draftId);
    }

    const reportFailure = (message: string, description?: string) => {
      setPending(null);
      updateDraftInput(finalDraft.draftId, text);
      if (
        background &&
        useChatDraftStore.getState().draftsById[finalDraft.draftId]?.promoting
      ) {
        state.markSendFailed(finalDraft.draftId, message);
      }
      toast.error(message, {
        description,
        action: background ? {
          label: "Review draft",
          onClick: () => setActiveDraft(finalDraft.draftId),
        } : undefined,
      });
      sendInFlightRef.current = false;
    };

    void (async () => {
      let blocked = executionHostId === null
        ? await useProviderHealth.getState().ensureReady(finalDraft.provider)
        : null;
      if (
        blocked?.installed && blocked.login_command
        && await startsOnSignedInAccount(finalDraft.provider, finalDraft.threadId)
      ) blocked = null;
      if (blocked) {
        const reason = (blocked.message ?? "The agent isn't available").replace(
          /\.$/,
          "",
        );
        if (background) {
          reportFailure(reason);
          return;
        }
        setPending(null);
        updateDraftInput(finalDraft.draftId, text);
        readinessErrorRef.current = reason;
        state.markSendFailed(finalDraft.draftId, reason);
        sendInFlightRef.current = false;
        return;
      }
      setPending((p) =>
        p
          ? {
              ...p,
              phase: sendHostId !== null
                ? "creating-on-host"
                : worktreeProjectPath
                  ? "creating-worktree"
                  : "creating-workspace",
            }
          : p,
      );
      const sourceWorkspaceId =
        finalDraft.target.kind === "existing_workspace"
          ? finalDraft.target.workspaceId
          : null;
      if (sourceWorkspaceId) {
        const sessionAttachments =
          useAgentChatStore
            .getState()
            .threads[finalDraft.threadId]?.stagedAttachments.filter(
              (attachment) => attachment.kind === "session",
            ) ?? [];
        await Promise.all(
          sessionAttachments.map(async (attachment) => {
            try {
              const context = await agentChatGetSessionContext(
                sourceWorkspaceId,
                attachment.ref,
                utilitySelectionFromStores(),
              );
              updateStagedAttachment(finalDraft.threadId, attachment.id, {
                resolvedContent: context.content,
                metadata: metadataFromSessionContext(
                  context,
                  attachment.metadata,
                ),
              });
            } catch (error) {
              console.warn(
                `[agent-chat] session handoff refresh failed for ${attachment.ref}`,
                error,
              );
              // Fail closed. The read only fails when the conversation is
              // gone or out of this workspace's scope, and sending the
              // previously resolved transcript anyway would hand the agent a
              // stale — possibly cross-workspace — history. Clearing the
              // content trips the unresolved-handoff guard below, which
              // restores the composer with an actionable toast.
              updateStagedAttachment(finalDraft.threadId, attachment.id, {
                resolvedContent: "",
                metadata: {
                  ...attachment.metadata,
                  isLoading: false,
                  error: String(error),
                },
              });
            }
          }),
        );
      }
      const imageIds = imageAttachmentIds(liveAttachments);
      if (imageIds.length > 0) await awaitImageStaging(imageIds);
      const freshAttachments =
        useAgentChatStore.getState().threads[finalDraft.threadId]
          ?.stagedAttachments ?? [];
      const unstaged = unstagedImageAttachments(freshAttachments);
      if (unstaged.length > 0) {
        reportFailure(
          "An attached image failed to upload — remove it and try again.",
        );
        return;
      }
      const imageRefs = buildImageRefs(freshAttachments);
      const activeFreshAttachments = activeAttachments(text, freshAttachments);
      const unavailableSession = activeFreshAttachments.find(
        (attachment) =>
          attachment.kind === "session" && !attachment.resolvedContent?.trim(),
      );
      if (unavailableSession) {
        reportFailure(
          "Conversation handoff could not be loaded",
          `Remove ${unavailableSession.metadata.label} or try again.`,
        );
        return;
      }
      if (workflowCommand) {
        const problem = workflowAttachmentProblem(activeFreshAttachments);
        if (problem) {
          reportFailure(problem.title, problem.description);
          return;
        }
      }
      const attachmentBlock = buildAttachmentBlock(activeFreshAttachments);

      const result = await materializeAndSend(
        sendDraft,
        workflowCommand ? workflowCommand.goal : text,
        cwdForSession,
        {
          markPromoting: state.markPromoting,
          markMaterialized: state.markMaterialized,
          markPromoted: state.markPromoted,
          markSendFailed: state.markSendFailed,
          markManualPromptRequired: state.markManualPromptRequired,
          markPromptRetained: state.markPromptRetained,
          ensureThread: chat.ensureThread,
          appendUserMessage: chat.appendUserMessage,
          removeUserMessageByNonce: chat.removeUserMessageByNonce,
          setModel: chat.setModel,
          setPermissionMode: chat.setPermissionMode,
          setSessionLaunchMode: chat.setSessionLaunchMode,
          setEffort: chat.setEffort,
          setContextWindow: chat.setContextWindow,
          setServiceTier: chat.setServiceTier,
          setMode: chat.setMode,
          refreshSkillSelection: (selection, effectiveCwd) =>
            refreshSkillSelectionForCwd(
              selection,
              sourceSkills,
              cwdForSession,
              effectiveCwd,
              finalDraft.provider,
            ),
          getIncludePlugins: () => useSkillsStore.getState().includePlugins,
        },
        skillSelection,
        attachmentBlock,
        imageRefs,
        imageDisplaySources,
        worktreeProjectPath,
        (phase) => setPending((p) => (p ? { ...p, phase } : p)),
        {
          background,
          firstTurn: workflowCommand
            ? ({ workspaceId, threadId }) => launchChatWorkflow({
              workspaceId,
              threadId,
              goal: workflowCommand.goal,
              context: attachmentBlock,
              provider: finalDraft.provider,
              model: finalDraft.model,
              anchorEventId: null,
            }).then(() => undefined)
            : undefined,
        },
      );
      if (result.success) {
        void useProviderHealth
          .getState()
          .noteProviderSuccess(finalDraft.provider);
        if (
          !background &&
          useChatDraftStore.getState().activeDraftId === finalDraft.draftId
        ) {
          setActiveDraft(null);
        }
        clearStagedAttachments(finalDraft.threadId);
        const draftIdToClear = finalDraft.draftId;
        setTimeout(() => clearDraft(draftIdToClear), CLEAR_AFTER_PROMOTION_MS);
      } else {
        reportFailure(`Send failed: ${formatProviderError(result.error)}`);
        // A materialize failure often means the provider runtime itself
        // is broken — re-probe (bypassing the TTL) so the status banner
        // explains why instead of leaving only a transient toast.
        void useProviderHealth
          .getState()
          .refresh(finalDraft.provider, { force: true });
      }
      sendInFlightRef.current = false;
    })();
  }, [
    draft.draftId,
    appHomeDir,
    existingWorkspaceCwd,
    existingWorkspaceProjectRoot,
    activeSidebarWorkspaceId,
    activeSidebarProjectPath,
    setActiveDraft,
    clearDraft,
    clearStagedAttachments,
    updateStagedAttachment,
    updateDraftInput,
    onBackgroundStarted,
  ]);

  const handleAttachFile = useCallback(
    (match: FileMatch) => {
      const id = randomUUID();
      const filename = basename(match.path);
      addStagedAttachment(draft.threadId, {
        id,
        kind: "file",
        ref: match.absolute_path,
        metadata: { label: filename, isLoading: true },
      });
      void (async () => {
        try {
          const info = await readFileForAttachment(
            match.absolute_path,
            displayCwd ?? null,
          );
          updateStagedAttachment(draft.threadId, id, {
            resolvedContent: buildFileResolvedContent(info),
            metadata: {
              label: filename,
              lineCount: info.lineCount,
              lineCountLowerBound: info.lineCountLowerBound,
              bytes: info.bytes,
              isTruncated: info.truncated,
              isLoading: false,
              fetchedAt: Date.now(),
            },
          });
        } catch (err) {
          updateStagedAttachment(draft.threadId, id, {
            metadata: {
              label: filename,
              isLoading: false,
              error: String(err),
            },
          });
        }
      })();
    },
    [draft.threadId, displayCwd, addStagedAttachment, updateStagedAttachment],
  );

  const handleAttachImage = useCallback(
    async (file: File) => {
      const allowed = ["image/png", "image/jpeg", "image/webp", "image/gif"];
      if (!allowed.includes(file.type)) {
        toast.error("Image type not supported", {
          description: `${file.type || "unknown type"} — supported: png, jpeg, webp, gif`,
        });
        return;
      }
      const id = randomUUID();
      const label = file.name || `pasted-image-${Date.now()}.png`;
      addStagedAttachment(draft.threadId, {
        id,
        kind: "image",
        ref: `image:${id}`,
        metadata: {
          label,
          bytes: file.size,
          isLoading: true,
        },
      });
      try {
        const buffer = await file.arrayBuffer();
        const bytes = new Uint8Array(buffer);
        updateStagedAttachment(draft.threadId, id, {
          resolvedImage: { mime: file.type, bytes },
          metadata: {
            label,
            bytes: file.size,
            isLoading: false,
            fetchedAt: Date.now(),
          },
        });
        beginImageStaging(draft.threadId, id, bytes, file.type);
      } catch (err) {
        updateStagedAttachment(draft.threadId, id, {
          metadata: {
            label,
            bytes: file.size,
            isLoading: false,
            error: String(err),
          },
        });
      }
    },
    [draft.threadId, addStagedAttachment, updateStagedAttachment],
  );

  const handleAttachFolder = useCallback(
    (match: FolderMatch) => {
      const id = randomUUID();
      const folderName = basename(match.path);
      addStagedAttachment(draft.threadId, {
        id,
        kind: "folder",
        ref: match.absolute_path,
        metadata: { label: folderName, isLoading: true },
      });
      void (async () => {
        try {
          const info = await readFolderForAttachment(
            match.absolute_path,
            displayCwd ?? null,
            2,
          );
          updateStagedAttachment(draft.threadId, id, {
            resolvedContent: buildFolderResolvedContent(info),
            metadata: {
              label: folderName,
              isLoading: false,
              fetchedAt: Date.now(),
            },
          });
        } catch (err) {
          updateStagedAttachment(draft.threadId, id, {
            metadata: {
              label: folderName,
              isLoading: false,
              error: String(err),
            },
          });
        }
      })();
    },
    [draft.threadId, displayCwd, addStagedAttachment, updateStagedAttachment],
  );

  const handleAttachIssue = useCallback(
    (summary: GitHubIssue) => {
      if (!displayCwd) return;
      const id = randomUUID();
      const initialState = (
        summary.state.toLowerCase() === "closed" ? "closed" : "open"
      ) as "open" | "closed";
      addStagedAttachment(draft.threadId, {
        id,
        kind: "issue",
        ref: `#${summary.number}`,
        metadata: {
          label: `#${summary.number} ${summary.title}`,
          state: initialState,
          isLoading: true,
        },
      });
      void (async () => {
        try {
          const detail = await getGithubIssueByPath(displayCwd, summary.number);
          updateStagedAttachment(draft.threadId, id, {
            resolvedContent: buildIssueResolvedContent(detail),
            metadata: {
              label: `#${detail.number} ${detail.title}`,
              state: (detail.state.toLowerCase() === "closed"
                ? "closed"
                : "open") as "open" | "closed",
              fetchedAt: Date.now(),
              isLoading: false,
            },
          });
        } catch (err) {
          updateStagedAttachment(draft.threadId, id, {
            metadata: {
              label: `#${summary.number} ${summary.title}`,
              state: initialState,
              isLoading: false,
              error: String(err),
            },
          });
        }
      })();
    },
    [draft.threadId, displayCwd, addStagedAttachment, updateStagedAttachment],
  );

  const handleAttachPr = useCallback(
    (summary: PullRequestInfo) => {
      if (!displayCwd) return;
      const id = randomUUID();
      const upper = summary.state.toUpperCase();
      const initialState: "open" | "closed" | "merged" | "draft" =
        upper === "MERGED"
          ? "merged"
          : upper === "CLOSED"
            ? "closed"
            : summary.is_draft
              ? "draft"
              : "open";
      addStagedAttachment(draft.threadId, {
        id,
        kind: "pr",
        ref: `!${summary.number}`,
        metadata: {
          label: `#${summary.number} ${summary.title}`,
          state: initialState,
          isLoading: true,
        },
      });
      void (async () => {
        try {
          const [detail, diff] = await Promise.all([
            getGithubPrByPath(displayCwd, summary.number),
            getGithubPrDiffByPath(displayCwd, summary.number, false),
          ]);
          const detailUpper = detail.state.toUpperCase();
          const resolvedState: "open" | "closed" | "merged" | "draft" =
            detailUpper === "MERGED"
              ? "merged"
              : detailUpper === "CLOSED"
                ? "closed"
                : detail.is_draft
                  ? "draft"
                  : "open";
          updateStagedAttachment(draft.threadId, id, {
            resolvedContent: buildPrResolvedContent(detail, diff),
            metadata: {
              label: `#${detail.number} ${detail.title}`,
              state: resolvedState,
              fetchedAt: Date.now(),
              isLoading: false,
            },
          });
        } catch (err) {
          updateStagedAttachment(draft.threadId, id, {
            metadata: {
              label: `#${summary.number} ${summary.title}`,
              state: initialState,
              isLoading: false,
              error: String(err),
            },
          });
        }
      })();
    },
    [draft.threadId, displayCwd, addStagedAttachment, updateStagedAttachment],
  );

  const handleAttachSession = useAttachSessionHandoff(
    draft.threadId,
    sessionWorkspaceId,
  );

  const stagedSessionWorkspaceRef = useRef(sessionWorkspaceId);
  useEffect(() => {
    const previous = stagedSessionWorkspaceRef.current;
    stagedSessionWorkspaceRef.current = sessionWorkspaceId;
    if (previous === null || previous === sessionWorkspaceId) return;
    const staged =
      useAgentChatStore.getState().threads[draft.threadId]?.stagedAttachments ??
      EMPTY_ATTACHMENTS;
    const orphaned = staged.filter(
      (attachment) => attachment.kind === "session",
    );
    if (orphaned.length === 0) return;
    for (const attachment of orphaned) {
      removeStagedAttachment(draft.threadId, attachment.id);
    }
    toast.warning("Conversation handoffs removed", {
      description:
        "They belonged to the previous workspace — attach them again from the new one.",
    });
  }, [sessionWorkspaceId, draft.threadId, removeStagedAttachment]);

  const [repoSupported, setRepoSupported] = useState<boolean | null>(null);
  const [providerCliInstalled, setProviderCliInstalled] = useState<
    boolean | null
  >(null);
  const [providerAuthenticated, setProviderAuthenticated] = useState<
    boolean | null
  >(null);
  useEffect(() => {
    if (!displayCwd) {
      setRepoSupported(false);
      setProviderCliInstalled(null);
      setProviderAuthenticated(null);
      return;
    }
    let cancelled = false;
    void (async () => {
      const status = await fetchProviderAuth(displayCwd);
      if (cancelled) return;
      setRepoSupported(status.supported);
      setProviderCliInstalled(status.installed);
      setProviderAuthenticated(status.installed && status.authenticated);
    })();
    return () => {
      cancelled = true;
    };
  }, [displayCwd]);

  const handleStop = useCallback(() => {}, []);

  const handleProviderModelChange = useCallback(
    (nextProvider: ChatDraft["provider"], nextModel: string | null) => {
      if (nextProvider === draft.provider) {
        updateDraftConfig(draft.draftId, { model: nextModel });
        return;
      }
      const defaults = capabilityDefaults(nextProvider, nextModel);
      updateDraftConfig(draft.draftId, {
        provider: nextProvider,
        model: nextModel,
        mode: normalizeChatModeForProvider(nextProvider, draft.mode),
        permissionMode: defaults.permissionMode,
        effort: defaults.effort,
        contextWindow: defaults.contextWindow,
        serviceTier: "default",
      });
    },
    [draft.draftId, draft.mode, draft.provider, updateDraftConfig],
  );

  const handleModelChange = useCallback(
    (next: string) => {
      const nextModel = capabilities?.models.find((item) => item.id === next);
      updateDraftConfig(draft.draftId, {
        model: next,
        ...(nextModel ? { serviceTier: resolveServiceTier(nextModel, draft.serviceTier) } : {}),
      });
    },
    [draft.draftId, draft.serviceTier, capabilities, updateDraftConfig],
  );
  const handlePermissionModeChange = useCallback(
    (next: string) =>
      updateDraftConfig(draft.draftId, { permissionMode: next }),
    [draft.draftId, updateDraftConfig],
  );
  const handleEffortChange = useCallback(
    (next: string) => updateDraftConfig(draft.draftId, { effort: next }),
    [draft.draftId, updateDraftConfig],
  );
  const handleContextWindowChange = useCallback(
    (next: string) => updateDraftConfig(draft.draftId, { contextWindow: next }),
    [draft.draftId, updateDraftConfig],
  );
  const handleServiceTierChange = useCallback(
    (next: string) => updateDraftConfig(draft.draftId, { serviceTier: next }),
    [draft.draftId, updateDraftConfig],
  );

  const handleModeActivate = useCallback(
    (newMode: ActivePillMode) => {
      updateDraftConfig(draft.draftId, {
        mode: isChatModeSupported(draft.provider, newMode)
          ? newMode
          : "default",
      });
    },
    [draft.draftId, draft.provider, updateDraftConfig],
  );
  const handleModeRemove = useCallback(() => {
    updateDraftConfig(draft.draftId, { mode: "default" });
  }, [draft.draftId, updateDraftConfig]);

  const handleChangeTarget = useCallback(
    (target: ChatDraft["target"]) => {
      if (target.kind === "home") {
        updateDraftConfig(draft.draftId, { lockedToHome: true });
      }
      if (
        draft.target.kind === "existing_workspace" &&
        target.kind !== "existing_workspace"
      ) {
        updateDraftConfig(draft.draftId, { hostId: existingWorkspaceHostId });
      }
      updateDraftTarget(draft.draftId, target);
    },
    [
      draft.draftId,
      draft.target.kind,
      existingWorkspaceHostId,
      updateDraftConfig,
      updateDraftTarget,
    ],
  );
  const handleChangeHostId = useCallback(
    (hostId: number | null) => {
      if (
        draft.target.kind === "existing_workspace" &&
        hostId !== existingWorkspaceHostId
      ) {
        if (
          existingWorkspaceProjectRoot &&
          existingWorkspaceProjectRoot !== appHomeDir
        ) {
          updateDraftTarget(draft.draftId, {
            kind: "project",
            projectPath: existingWorkspaceProjectRoot,
          });
        } else {
          handleChangeTarget({ kind: "home" });
        }
      }
      updateDraftConfig(draft.draftId, { hostId });
    },
    [
      draft.draftId,
      draft.target.kind,
      existingWorkspaceHostId,
      existingWorkspaceProjectRoot,
      appHomeDir,
      handleChangeTarget,
      updateDraftConfig,
      updateDraftTarget,
    ],
  );
  const handleChangeCheckoutMode = useCallback(
    (mode: "current" | "worktree") =>
      updateDraftConfig(draft.draftId, { checkoutMode: mode }),
    [draft.draftId, updateDraftConfig],
  );
  const handleChangeWorktreeName = useCallback(
    (name: string) => updateDraftConfig(draft.draftId, { worktreeName: name }),
    [draft.draftId, updateDraftConfig],
  );
  const handleChangeBaseBranch = useCallback(
    (branch: string) =>
      updateDraftConfig(draft.draftId, { baseBranch: branch }),
    [draft.draftId, updateDraftConfig],
  );

  const projectName = scopeProjectPath ? basename(scopeProjectPath) : "Home";
  const ProjectIcon = scopeProjectPath ? Folder : Home;
  const draftToolbar = (
    <ThreadScopeRow
      projectPicker={
        <ProjectScopePopover
          trigger={
            <button
              type="button"
              disabled={draft.promoting}
              aria-label={`Project: ${projectName}`}
              title={scopeProjectPath ?? projectName}
              className={cn(SCOPE_TRIGGER, "font-semibold text-foreground")}
            >
              <ProjectIcon className="size-4" aria-hidden />
              <span className="max-w-48 truncate">{projectName}</span>
              <ChevronDown className="size-3 text-subtle-foreground" aria-hidden />
            </button>
          }
          onChangeTarget={handleChangeTarget}
          isHome={draft.target.kind === "home"}
          activeProjectPath={scopeProjectPath}
          disabled={draft.promoting}
          side="bottom"
        />
      }
      projectPath={scopeProjectPath}
      hostId={threadHostId}
      onChangeHostId={handleChangeHostId}
      checkoutMode={draft.checkoutMode ?? "current"}
      worktreeName={draft.worktreeName ?? ""}
      baseBranch={draft.baseBranch ?? ""}
      disabled={draft.promoting}
      onChangeCheckoutMode={handleChangeCheckoutMode}
      onChangeWorktreeName={handleChangeWorktreeName}
      onChangeBaseBranch={handleChangeBaseBranch}
    />
  );

  const composerEl = (
    <Composer
      draft={draft.inputDraft}
      cwd={displayCwd}
      provider={draft.provider}
      workspaceId={sessionWorkspaceId}
      threadId={draft.threadId}
      model={draft.model}
      permissionMode={draft.permissionMode}
      effort={draft.effort}
      contextWindow={draft.contextWindow}
      serviceTier={draft.serviceTier ?? "default"}
      activeModel={activeModel}
      effortLabelMap={effortLabelMap}
      permissionModes={permissionModes}
      ultrathinkInBodyText={hasUltrathinkInBodyText(draft.inputDraft)}
      streaming={draft.promoting}
      sessionReady={true}
      workflowsAvailable={draftWorkflowsAvailable}
      isDraft={!pending}
      focusOnMount={focusOnMount || focusComposerAfterSubmit}
      showProviderPicker={true}
      showStopButton={false}
      errorMessage={draft.lastSendError}
      noticeMessage={draft.manualPromptRequired
        ? "The launch command reached a terminal. Paste this prompt only when the agent's input is visible. Sending here starts a separate chat."
        : null}
      noticeAction={draft.manualPromptRequired ? {
        label: "Copy prompt",
        onClick: () => {
          void copyToClipboard(draft.inputDraft).then((copied) => {
            if (copied) toast.success("Prompt copied");
            else toast.error(COPY_FAILED_MESSAGE);
          });
        },
      } : undefined}
      zone1Override={pending ? null : draftToolbar}
      stripSlot={
        !pending && draft.importedHistoryThreadId ? (
          <p className="px-3 py-2 text-body text-muted-foreground">
            Imported history will be included with your first message.
          </p>
        ) : null
      }
      mode={normalizedMode}
      stagedAttachments={stagedAttachments}
      onRemoveAttachment={(id) => {
        const staged = useAgentChatStore
          .getState()
          .threads[draft.threadId]?.stagedAttachments.find(
            (a) => a.id === id,
          )?.stagedImage;
        if (staged) discardStagedImage(staged.path);
        removeStagedAttachment(draft.threadId, id);
      }}
      onAttachFile={handleAttachFile}
      onAttachFolder={handleAttachFolder}
      onAttachIssue={handleAttachIssue}
      onAttachPr={handleAttachPr}
      onAttachSession={handleAttachSession}
      onAttachImage={handleAttachImage}
      modelSupportsImages={draft.provider === "acp" ? acpCatalog?.supports_images ?? false : activeModel?.supports_images ?? false}
      repoSupported={repoSupported}
      providerKind={existingWorkspaceProviderKind}
      providerCliInstalled={providerCliInstalled}
      providerAuthenticated={providerAuthenticated}
      onDraftChange={(next) => updateDraftInput(draft.draftId, next)}
      onSubmit={() => handleSubmit()}
      onBackgroundSubmit={!pending && !draft.promoting ? () => handleSubmit(true) : undefined}
      onStop={handleStop}
      onProviderModelChange={handleProviderModelChange}
      onModelChange={handleModelChange}
      onPermissionModeChange={handlePermissionModeChange}
      onEffortChange={handleEffortChange}
      onContextWindowChange={handleContextWindowChange}
      onServiceTierChange={handleServiceTierChange}
      onModeActivate={handleModeActivate}
      onModeRemove={handleModeRemove}
    />
  );

  // GUI chrome (Agent Chat Beta) suppresses the placeholder header the
  // same way it suppresses AgentChatPaneHeader for a sole-root chat
  // pane — the titlebar's "Agent Chat" draft pill covers the label
  // (see TitleBarDraftSlots in title-bar.tsx). Legacy chrome keeps the
  // h-7 band so the draft doesn't look "naked" next to a real pane.
  const enableAgentChat = useFeatureFlags((s) => s.enableAgentChat);

  const surfaceRef = useRef<HTMLDivElement>(null);
  const composerFocusRequest = useDraftComposerFocusStore((s) => s.request);
  useEffect(() => {
    if (composerFocusRequest?.draftId !== draft.draftId) return;
    useDraftComposerFocusStore.getState().clear();
    const card = surfaceRef.current?.querySelector<HTMLElement>(
      '[data-testid="composer-wrapper"]',
    );
    if (!isTouchScreen()) {
      card
        ?.querySelector<HTMLTextAreaElement>("textarea")
        ?.focus({ preventScroll: true });
    }
    if (card) pulseComposerCard(card);
  }, [composerFocusRequest, draft.draftId]);

  const waitingForCatalog =
    (draft.bootstrapModel === true && !draft.model) ||
    (draft.provider !== "acp" && !nativeCapabilities);
  useEffect(() => {
    if (waitingForCatalog) void refreshProviderCapabilitiesForIntent(draft.provider);
  }, [waitingForCatalog, draft.provider]);

  const handleProjectOpened = useCallback(
    (projectPath: string) =>
      updateDraftTarget(draft.draftId, { kind: "project", projectPath }),
    [draft.draftId, updateDraftTarget],
  );

  return (
    <div
      ref={surfaceRef}
      data-draft-surface=""
      className="relative flex h-full w-full flex-col bg-background"
    >
      {!enableAgentChat && <DraftSurfaceHeader />}
      {!connectAgentShown && (
        <ProviderStatusNotice
          provider={draft.provider}
          workspaceId={sessionWorkspaceId}
        />
      )}
      <ProviderUpdateNotice provider={draft.provider} threadId={draft.threadId} remote={threadHostId !== null} />
      <div className="flex-1 min-h-0 overflow-hidden">
        {pending ? (
          <DraftPendingConversation pending={pending} composer={composerEl} />
        ) : (
          <ChatHomeLanding
            composer={composerEl}
            agents={threadHostId === null ? { selected: draft.provider } : undefined}
            onProjectOpened={handleProjectOpened}
            workspaceId={sessionWorkspaceId}
          />
        )}
      </div>
    </div>
  );
}

interface DraftPendingState {
  text: string;
  images: UserMessageImage[];
  phase: MaterializePhase | "checking-provider";
  deviceName?: string | null;
}

const PHASE_LABEL: Record<DraftPendingState["phase"], string> = {
  "checking-provider": "Checking the agent…",
  "creating-on-host": "Setting up on the device…",
  "creating-worktree": "Creating worktree…",
  "creating-workspace": "Setting up workspace…",
  "starting-session": "Starting session…",
  sending: "Sending…",
};

function DraftPendingConversation({
  pending,
  composer,
}: {
  pending: DraftPendingState;
  composer: ReactNode;
}) {
  const item: UserMessageItem = {
    kind: "user_message",
    id: "draft-pending",
    seq: 0,
    text: pending.text,
    images: pending.images.length > 0 ? pending.images : undefined,
  };
  const mobile = useMobileLayout();
  return (
    <div className={cn("flex h-full w-full flex-col", mobile ? "p-px" : "p-0.5")}>
      <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
        <div className={cn(CHAT_COLUMN, "row-in flex flex-col gap-4 py-6")}>
          <UserMessage item={item} />
          <div
            className="flex min-h-6.5 items-center gap-2.5 text-label"
            role="status"
            aria-label="Starting the agent"
          >
            <StatusSymbol status="working" labelled={false} />
            <span className="font-medium text-foreground">
              {pending.phase === "creating-on-host" && pending.deviceName
                ? `Setting up on ${pending.deviceName}…`
                : PHASE_LABEL[pending.phase]}
            </span>
          </div>
        </div>
      </div>
      {composer}
    </div>
  );
}

/**
 * Placeholder chrome that matches AgentChatPaneHeader's visual band
 * (the shared inline PanelHeader) so the draft surface doesn't look
 * "naked" next to a
 * materialized pane. Drafts have no session yet, so the session
 * selector / split / close controls from the real pane header don't
 * apply — we only borrow the silhouette.
 */
function DraftSurfaceHeader() {
  return (
    <PanelHeader
      className="gap-1 bg-background px-1.5"
      data-testid="draft-surface-header"
    >
      <span className="px-1.5 text-label text-muted-foreground">Agent Chat</span>
    </PanelHeader>
  );
}
