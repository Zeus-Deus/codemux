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
import { FullAccessNotice } from "./FullAccessNotice";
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

/** Grace period between `markPromoted` and `clearDraft`. Gives any
 *  in-flight selector a chance to observe the promotion before the
 *  draft is swept. Matches the window called out in §9 of the plan. */
const CLEAR_AFTER_PROMOTION_MS = 5000;

/** Stable empty array so the attachment-slice selector doesn't return
 *  a fresh reference every render and retrigger the chip-strip render
 *  effect in an infinite loop. */
const EMPTY_ATTACHMENTS: Attachment[] = [];

/**
 * Top-level draft surface. Reads the active draft, wires a Composer
 * against it, and promotes the draft via `materializeAndSend` on the
 * first message send.
 */
export function DraftChatSurface() {
  const draft = useChatDraftStore(selectActiveDraft);
  const [focusDraftId, setFocusDraftId] = useState<string | null>(null);
  useEffect(() => {
    // The child composer consumes the request on mount. Do not carry it
    // into later visits to the same draft after the user moves focus away.
    if (focusDraftId === draft?.draftId) setFocusDraftId(null);
  }, [draft?.draftId, focusDraftId]);
  if (!draft) return null;
  // Key on the draft id so a slot swap (home → project) remounts with a
  // fresh resolved-cwd effect instead of carrying stale state.
  return (
    <DraftChatSurfaceInner
      key={draft.draftId}
      draft={draft}
      focusOnMount={focusDraftId === draft.draftId}
      onBackgroundStarted={setFocusDraftId}
    />
  );
}

/**
 * A single 300ms ring around the composer card, for a "New agent" press that
 * lands on the draft already on screen. Run through the Web Animations API so
 * it never fights the classes the Composer owns, and skipped under reduced
 * motion (the caret moving into the composer is feedback enough there).
 */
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

  // Persisted drafts can predate a provider switch or a capability change.
  // Heal unsupported pills immediately so they neither render nor survive to
  // the first-send materialization path.
  useEffect(() => {
    if (normalizedMode !== draft.mode) {
      updateDraftConfig(draft.draftId, { mode: normalizedMode }, { automatic: true });
    }
  }, [draft.draftId, draft.mode, normalizedMode, updateDraftConfig]);

  // Step 8 Stage 2 — staged attachments live on the agent-chat slice
  // keyed by `draft.threadId` (pre-minted; survives materialize). The
  // chip strip + popup pick → onAttachFile flow is identical to
  // AgentChatPane's; the only divergence is that the attachment block
  // is forwarded to `materializeAndSend` rather than read from a
  // mounted slice's `handleSubmit`.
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

  // Device of the workspace an `existing_workspace` draft targets; null when
  // it's local (or not hydrated yet).
  const existingWorkspaceHostId = useAppStore((s) => {
    if (draft.target.kind !== "existing_workspace") return null;
    const wsId = draft.target.workspaceId;
    return (
      s.appState?.workspaces.find((w) => w.workspace_id === wsId)?.host_id ??
      null
    );
  });
  // Where the thread will run: an existing workspace stays on its own
  // device; anything the first send creates goes to the picked device.
  const threadHostId =
    draft.target.kind === "existing_workspace"
      ? existingWorkspaceHostId
      : (draft.hostId ?? null);

  // A draft can outlive its device (removed here or on another machine).
  // Fall back to this device once the list has loaded cleanly, rather than
  // sending to a device that no longer exists. A retry in flight after a
  // failed load clears the error but still holds the failed load's empty
  // list, so wait for it to settle before reading the list as complete.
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

  // Seed the home draft's target with the active sidebar workspace on
  // mount. Gated on appHomeDir so a home-rooted workspace (where
  // `project_root === $HOME`) stays on the general Home landing rather
  // than being mistaken for a real project. Runs once per draft: as
  // soon as the target flips away from "home" the guard short-circuits
  // every subsequent render, so the user's later picker changes stick.
  //
  // Skipped entirely when `draft.lockedToHome` is set — that flag is
  // raised by the sidebar's explicit "New agent" button, whose tooltip
  // promises "New chat in home directory". Honouring that beats
  // mirroring the sidebar context when the user has explicitly asked
  // for the home landing. Also skipped once a device is picked:
  // re-targeting to the active sidebar workspace would silently run the
  // thread wherever that workspace lives instead of on the device.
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

  // Project root of the workspace targeted by an `existing_workspace`
  // draft. Scopes the ThreadScopeRow's checkout/branch controls to the
  // targeted workspace's project (not unrelated ones).
  const existingWorkspaceProjectRoot = useAppStore((s) => {
    if (draft.target.kind !== "existing_workspace") return null;
    const wsId = draft.target.workspaceId;
    const ws = s.appState?.workspaces.find((w) => w.workspace_id === wsId);
    return ws?.project_root ?? ws?.cwd ?? null;
  });

  // Hosting product of the targeted workspace, so the composer's attach
  // rows name the right product and CLI. Null for a home draft, which
  // has no checkout yet — the composer then falls back to GitHub
  // wording, matching every other unclassified surface.
  const existingWorkspaceProviderKind = useAppStore((s) => {
    if (draft.target.kind !== "existing_workspace") return null;
    const wsId = draft.target.workspaceId;
    return (
      s.appState?.workspaces.find((w) => w.workspace_id === wsId)
        ?.provider_kind ?? null
    );
  });

  // Thread Scope redesign — resolved project root fed to `ThreadScopeRow`
  // for the checkout + branch controls. `null` for home drafts (no
  // project) and for an `existing_workspace` target whose workspace
  // hasn't hydrated into app-state yet.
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

  // Session history is workspace-scoped. A brand-new Home/project draft has
  // no workspace identity yet, so `@session:` stays unavailable until the
  // user targets an existing workspace; once materialised, the live pane
  // automatically exposes it.
  const sessionWorkspaceId =
    draft.target.kind === "existing_workspace"
      ? draft.target.workspaceId
      : null;
  // `/workflow` runs against this machine's checkouts: a draft that will run
  // on another device, an attach-only workspace, or a remote client can't.
  const agentChatEnabled = useFeatureFlags((state) => state.enableAgentChat);
  const targetAttachOnly = useAppStore((state) =>
    draft.target.kind === "existing_workspace"
      ? !!state.appState?.workspaces.find((workspace) => workspace.workspace_id === sessionWorkspaceId)?.attach_only
      : false,
  );
  const draftWorkflowsAvailable = agentChatEnabled && threadHostId === null && !targetAttachOnly && !isRemoteClient();

  // Synchronous guard against duplicate submissions while a single
  // materialise is in flight. Mirrors AgentChatPane's send-in-flight
  // ref pattern.
  const sendInFlightRef = useRef(false);

  // The composer error a readiness block left behind. It describes the
  // provider, not the message, so it clears itself once the provider
  // recovers (Sign in, Re-check, or the focus re-probe) instead of
  // lingering until the next send.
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

  // Instant-feedback state (Bug 2 fix): once the user submits, we render
  // the just-sent conversation (their bubble + a phase status line) in
  // place of the landing, so the composer never sits dead for the
  // multi-second workspace/session bring-up. Cleared on failure (restore
  // composer); on success the surface unmounts as the live pane flips in.
  const [pending, setPending] = useState<DraftPendingState | null>(null);
  // The landing's "Connect an agent" card already says what each agent
  // needs, so the selected one's status banner would only repeat it. The
  // landing runs the probes; this only reads their answers.
  const firstRun = useFirstRun();
  const firstRunAgents = useFirstRunAgents(false);
  const connectAgentShown = !pending && threadHostId === null && firstRun &&
    !isRemoteClient() && firstRunAgents.needsAgent;
  // Once this surface has accepted a first send, every composer replacement
  // in the handoff (centered -> docked, or docked -> retry after failure)
  // should reclaim the caret. This state dies with the draft surface, so it
  // cannot make an unrelated chat steal focus later.
  const [focusComposerAfterSubmit, setFocusComposerAfterSubmit] =
    useState(false);

  // Warm the MCP servers as soon as the draft mounts so the up-front
  // prime cost overlaps the user composing, instead of blocking the
  // first `agent_chat_start_session`. Fire-and-forget; the backend
  // returns immediately and warms in the background.
  useEffect(() => {
    void primeChatMcp().catch(() => {
      /* best-effort */
    });
  }, []);

  // Pane readiness for interaction traces: a draft has no transcript to
  // hydrate, so its composer is usable as soon as the surface mounts. Without
  // this mark, a workspace switch that lands on the draft view settles its
  // trace only via the post-paint grace timer. Scoped to the targeted
  // workspace when the draft has one, mirroring the live pane's marks.
  useEffect(() => {
    markPaneReady("agent-chat", { target: sessionWorkspaceId ?? undefined });
  }, [sessionWorkspaceId]);

  const handleSubmit = useCallback((background = false) => {
    if (sendInFlightRef.current) return;
    // Re-read fresh state so a same-tick keystroke then Enter sees the
    // just-written text.
    const state = useChatDraftStore.getState();
    let currentDraft = state.draftsById[draft.draftId];
    if (!currentDraft) return;
    if (currentDraft.promoting) return;
    const text = parseMessageDelivery(currentDraft.inputDraft).text;
    if (!text) return;
    // `/btw` forks an existing session; a new chat has none to fork yet.
    // Say so and keep the draft rather than sending it as a first message.
    if (parseBtwCommand(text)) {
      toast.info("Start the chat first", {
        description: "Side questions fork the chat's session, so send a message before asking one.",
      });
      return;
    }
    // `/workflow <goal>` creates the chat, then starts a CodeMux workflow in
    // it instead of sending a first provider turn.
    const workflowCommand = parseWorkflowCommand(text);
    if (currentDraft.importedHistoryThreadId && workflowCommand) {
      toast.error("Send a chat message to continue with the imported history.");
      return;
    }
    if (workflowCommand && !workflowCommand.goal) {
      toast.error("Add a goal after /workflow", { description: "For example: /workflow review the auth module for security issues" });
      return;
    }

    // Submit-time salvage: if we're about to send a "home" draft while
    // a project-rooted sidebar workspace is active, silently re-route
    // the target to `existing_workspace` before handing off to
    // materialize. The mount-time seed effect normally catches this,
    // but if the user types-and-sends fast enough that the effect
    // hasn't run yet (React `useEffect` runs post-paint, and the
    // appHomeDir selector might still be null on the very first tick)
    // we'd otherwise hit `createHomeRootedWorkspace` and mint a
    // duplicate workspace.
    //
    // Skipped when `lockedToHome` or a device is set — same rationale
    // as the mount-time effect.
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
      // Re-read after the mutation so the snapshot handed to
      // materializeAndSend carries the corrected target.
      const refreshed =
        useChatDraftStore.getState().draftsById[currentDraft.draftId];
      if (refreshed) currentDraft = refreshed;
    }

    // "New worktree" from a workspace on a device belongs on that device.
    // Its project root is the local one, so forking it here would run the
    // thread on this machine while the picker shows the device. Send it as
    // a new thread for that project on the device instead. Only the copy
    // handed to materialize changes: the stored draft keeps its target, so
    // a failed send retries the same way.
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
            : // A device Home thread has no project to branch from.
              { ...currentDraft, checkoutMode: "current" };
      }
    }

    // Resolve the cwd the backend should launch under.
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
    // Resolve any `/skill-name` tokens in the draft text against the
    // skills registry. Same parser the live pane uses; bodies are
    // injected as a per-turn prefix by `materializeAndSend`.
    const sourceSkills = skillsForProvider(
      selectActiveSkills(useSkillsStore.getState(), cwdForSession),
      currentDraft.provider,
    );
    const skillSelection = resolveSkillSelection(text, sourceSkills, selectProviderCommands(currentDraft.provider, cwdForSession, currentDraft.threadId)(useProviderCommandsStore.getState()).commands);
    // Step 8 Stage 2 — snapshot staged attachments at submit time
    // (live store read avoids stale closure if a chip resolved
    // between the last render and Enter). Stage 2.1: filter to
    // attachments whose `@<basename>` token is still in the textarea
    // text, so deleting a token excludes the file from the first
    // turn injection.
    const liveSlice =
      useAgentChatStore.getState().threads[currentDraft.threadId];
    const liveAttachments = liveSlice?.stagedAttachments ?? [];
    // The staged images as `data:` URLs so both the pending conversation
    // below AND the optimistic user bubble in the new pane render their
    // thumbnails immediately (built from the in-memory bytes).
    const imageDisplaySources = buildImageDisplaySources(liveAttachments);

    // Thread Scope redesign — when the checkout popover is set to
    // "worktree", pass along the project root to fork from so
    // `materializeAndSend` defers worktree creation to this submit
    // (auto-naming from `text` when the name field was left empty).
    // `null` for "current" checkout or a home target (nothing to
    // fork), which keeps every pre-existing target-resolution path
    // byte-identical.
    const worktreeProjectPath =
      sendDraft.checkoutMode === "worktree"
        ? sendDraft.target.kind === "project"
          ? sendDraft.target.projectPath
          : sendDraft.target.kind === "existing_workspace"
            ? existingWorkspaceProjectRoot
            : null
        : null;

    // Instant feedback (Bug 2 fix): render the just-sent conversation and
    // clear the composer NOW, before the multi-second workspace/session
    // work begins. The status line advances through the real phases via
    // `materializeAndSend`'s `onPhase` hook.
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
      // Claim before clearing: the home slot must not reuse or discard the
      // sending draft while attachment preflight is still in flight.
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
      // Readiness first: a signed-out or missing CLI can never answer, so
      // creating a worktree and workspace for it only leaves debris behind.
      // The draft keeps its text and attachments; the banner carries the fix.
      // Local health cannot establish readiness on another device.
      let blocked = executionHostId === null
        ? await useProviderHealth.getState().ensureReady(finalDraft.provider)
        : null;
      // Signed out of the CLI's own login is no block for a draft that
      // starts on a signed-in extra provider account.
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
      // A conversation in another tab can advance while this draft is open.
      // Refresh every staged handoff at the last responsible moment so the
      // first provider turn receives the newest visible progress.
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
      // Images stage at attach time; await only stragglers, then read
      // fresh so staging patches (new attachment objects) are visible.
      const imageIds = imageAttachmentIds(liveAttachments);
      if (imageIds.length > 0) await awaitImageStaging(imageIds);
      const freshAttachments =
        useAgentChatStore.getState().threads[finalDraft.threadId]
          ?.stagedAttachments ?? [];
      const unstaged = unstagedImageAttachments(freshAttachments);
      if (unstaged.length > 0) {
        // A staged image never landed — block the send (the raw-bytes
        // fallback is gone) and restore the composer.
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
        // The provider started a session and took the turn — retire any
        // stale failure banner (no-op when nothing is bannered).
        void useProviderHealth
          .getState()
          .noteProviderSuccess(finalDraft.provider);
        // Flip to the real pane. The pending view stays mounted until
        // this surface unmounts, and the live pane renders the same
        // optimistically-appended bubble — flicker-free.
        if (
          !background &&
          useChatDraftStore.getState().activeDraftId === finalDraft.draftId
        ) {
          setActiveDraft(null);
        }
        // Clear the chips per-turn so the fresh AgentChatPane mount
        // doesn't render leftover chips from the draft surface.
        clearStagedAttachments(finalDraft.threadId);
        // §9: keep the draft entry for a grace period so any in-flight
        // UI can still observe the promotion before cleanup.
        const draftIdToClear = finalDraft.draftId;
        setTimeout(() => clearDraft(draftIdToClear), CLEAR_AFTER_PROMOTION_MS);
      } else {
        // `materializeAndSend` already rolled back its optimistic slice
        // bubble; drop the pending view and restore the composer text so
        // the user can retry. The error also surfaces via
        // `draft.lastSendError` on the composer.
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

  // Step 8 Stage 2 — chip lifecycle for the `@` mention popup.
  // Mirrors AgentChatPane's `handleAttachFile`: stage with
  // isLoading=true, fire `read_file_for_attachment`, patch the chip
  // with the resolved body (or an error indicator on failure). The
  // slice key is `draft.threadId` (pre-minted; reused by materialize)
  // so chips survive the draft → real-thread transition without
  // a separate transfer step.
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
          // `displayCwd` is the resolved cwd for the draft; null when
          // Home is selected. Passing null means relative_path comes
          // back null, which is fine — the chip falls back to the
          // filename and the agent reads via absolute path anyway.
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

  /** Step 8 Stage 6 — image counterpart for the draft surface.
   *  Mirrors AgentChatPane's `handleAttachImage`: validates the MIME,
   *  stages a chip with isLoading=true, resolves with the decoded
   *  bytes. Uses `draft.threadId` so chips survive the materialize
   *  transition. Resolved bytes live in-memory only — a session
   *  restart re-prompts the user to re-paste. */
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
        // Stage the bytes to disk NOW (off the send path); patches the
        // chip with `stagedImage` when it lands, or a chip error on
        // failure.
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

  /** Step 8 Stage 3 — folder counterpart for the draft surface.
   *  Uses `draft.threadId` so chips survive the materialize → real
   *  thread transition without a transfer step. */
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

  /** Step 8 Stage 4 — issue counterpart for the draft surface. Same
   *  loading-then-resolved chip lifecycle as AgentChatPane; targets
   *  `draft.threadId` so chips survive the materialize handoff. */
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

  /** Step 8 Stage 5 — PR counterpart for the draft surface. */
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

  // Session handoffs are workspace-scoped: a conversation staged while the
  // draft targeted workspace A is not readable from workspace B, and the
  // backend would reject the pre-send refresh with
  // `conversation_outside_workspace`. Drop those chips as soon as the target
  // moves so the composer never carries a transcript the new target can't
  // legitimately see.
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

  // Step 8 Stage 4 — preflight GitHub status. Mirrors AgentChatPane.
  // `null` means "not yet known"; the popup keeps GitHub entries
  // disabled while the preflight is in flight to avoid a flicker.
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
      // One host-scoped probe answers all three halves. Asking `gh`
      // whether it is signed in — as this used to — said nothing about a
      // GitLab checkout, so the menu offered entries the CLI could not
      // serve while the copy beside them named a different tool.
      const status = await fetchProviderAuth(displayCwd);
      if (cancelled) return;
      setRepoSupported(status.supported);
      setProviderCliInstalled(status.installed);
      // A missing CLI cannot be signed in — see AgentChatPane for why
      // this is `false` rather than "doesn't apply".
      setProviderAuthenticated(status.installed && status.authenticated);
    })();
    return () => {
      cancelled = true;
    };
  }, [displayCwd]);

  // The textarea onStop is a no-op during a draft — there's no session
  // to interrupt. The button only shows when streaming=true, which we
  // set only during the in-flight materialise window. Stopping
  // mid-materialise would leave orphan state on the backend; we
  // intentionally don't wire it.
  const handleStop = useCallback(() => {
    // No-op — see comment above.
  }, []);

  // Provider change during a draft is cheap because nothing is live —
  // just update the draft's recorded provider. A side effect: the
  // permission-mode default differs between providers, so we seed a
  // sensible default whenever the provider flips.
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
        // Commit the next provider's native permission default (via
        // capabilityDefaults → defaultPermissionModeForProvider). The
        // picker can *display* a fallback for null/unknown values without
        // mutating the draft, so leaving this null would make first-send
        // launch state diverge from the visible "Full access" label.
        permissionMode: defaults.permissionMode,
        effort: defaults.effort,
        contextWindow: defaults.contextWindow,
        // Speed tiers are provider/model-scoped: never carry a Fast
        // selection across a provider switch.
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

  // Drafts have no live session yet, so mode activation / removal
  // is state-only: we just stamp the new mode on the draft. On
  // materialize, `effectivePermissionMode` reads `draft.mode` and
  // overrides `permission_mode` for the `start_session` call (Plan
  // boots the SDK straight into plan mode — no restart needed
  // because there's no session to restart). Ask / Debug are
  // tracked at the slice level only; their prompt-wrappers land in
  // Stages 4 & 6.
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

  // Thread Scope redesign — the row rendered below the composer via
  // `belowComposerSlot`. Replaces the above-composer ProjectPicker
  // (home target) / WorktreePicker + DerivativeBranchPicker (project /
  // existing_workspace targets) that used to occupy `zone1Override`.
  // Worktree creation is no longer immediate: `checkoutMode` +
  // `worktreeName` + `baseBranch` are just draft config now, and
  // `handleSubmit` passes the resolved project path through to
  // `materializeAndSend`, which creates the worktree (auto-named from
  // the first message when the name is empty) as part of the same
  // submit that sends it.
  const handleChangeTarget = useCallback(
    (target: ChatDraft["target"]) => {
      // Picking Home is explicit: lock it first so the seed effect can't
      // bounce the target back to the active sidebar workspace.
      if (target.kind === "home") {
        updateDraftConfig(draft.draftId, { lockedToHome: true });
      }
      // Leaving an existing workspace keeps the device the picker showed
      // for it, rather than silently falling back to this one.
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
  const handleStartWithoutProject = useCallback(
    () => handleChangeTarget({ kind: "home" }),
    [handleChangeTarget],
  );
  const handleChangeHostId = useCallback(
    (hostId: number | null) => {
      // An existing workspace runs where it already lives. Picking another
      // device means "start a new workspace there" for the same project.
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

  const belowComposerSlot = (
    <ThreadScopeRow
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
      // While promoting, treat the composer like a streaming chat so
      // the submit button disables and a spinner could be added later.
      streaming={draft.promoting}
      // Drafts do not need a backend session to be considered ready —
      // Enter-to-send is always available as long as text is present.
      sessionReady={true}
      workflowsAvailable={draftWorkflowsAvailable}
      // No live session yet — drives the draft-variant placeholder copy and
      // the taller prompt box. Once the first prompt is sent, the docked
      // composer rests like the live pane's, so the hand-off to
      // AgentChatPane shows no resize at all.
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
      // Thread Scope redesign — the headline names the project and the
      // strip below the composer carries the rest of the scope; `null`
      // hides Composer's own zone-1 slot rather than falling back to a
      // plain cwd string.
      zone1Override={null}
      // The landing's one-time Full access explanation docks on the card's
      // top edge, beneath the mode tab.
      stripSlot={
        pending ? null : (
          <>
            {draft.importedHistoryThreadId && <p className="px-3 py-2 text-body text-muted-foreground">Imported history will be included with your first message.</p>}
            <FullAccessNotice
              permissionMode={draft.permissionMode}
              permissionModes={permissionModes}
            />
          </>
        )
      }
      // Sent, the scope row leaves the way the live pane's context row
      // does once a chat has a message.
      belowComposerSlot={pending ? undefined : belowComposerSlot}
      mode={normalizedMode}
      stagedAttachments={stagedAttachments}
      onRemoveAttachment={(id) => {
        // Best-effort delete of the backend staging file if this chip
        // was an image that already staged.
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

  // "New agent" asked for this draft's composer. Consumed once, after the
  // composer has mounted (child effects run first), so a repeat press on the
  // draft already on screen still moves the caret into it, and the card
  // pulses once so the press is visible even though the page is unchanged.
  const surfaceRef = useRef<HTMLDivElement>(null);
  const composerFocusRequest = useDraftComposerFocusStore((s) => s.request);
  useEffect(() => {
    if (composerFocusRequest?.draftId !== draft.draftId) return;
    useDraftComposerFocusStore.getState().clear();
    const card = surfaceRef.current?.querySelector<HTMLElement>(
      '[data-testid="composer-wrapper"]',
    );
    // On touch screens focusing would raise the keyboard over a chat the
    // user has only opened; the pulse still answers the press.
    if (!isTouchScreen()) {
      card
        ?.querySelector<HTMLTextAreaElement>("textarea")
        ?.focus({ preventScroll: true });
    }
    if (card) pulseComposerCard(card);
  }, [composerFocusRequest, draft.draftId]);

  // Opening a project from the empty home points this draft at it, the same
  // as picking it in the location control below the composer.
  // A draft that starts without a model (an automatic pick made before the
  // provider's catalog was known) waits for that catalog to choose one.
  // So does a landing with no catalog at all (a first run): the access chip
  // and model label would otherwise appear on the first picker open and
  // shift the landing under the pointer. Nothing else asks for it until a
  // picker opens, so fetch it here; it shares the picker's single flight.
  // A persisted catalog skips this, keeping discovery intent-driven.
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
      {/* Provider runtime health (probe-backed, TTL-cached): tell the
          user the selected provider can't run BEFORE they compose and
          send a first message into a session that will never start.
          Renders as a floating top overlay; needs `relative` above. */}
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
          // The headline is this surface's only project picker. The
          // pending view drops it, but a send is already in flight then,
          // and a failed send brings the landing back.
          <ChatHomeLanding
            composer={composerEl}
            agents={threadHostId === null ? { selected: draft.provider } : undefined}
            onProjectOpened={handleProjectOpened}
            projectName={scopeProjectPath ? basename(scopeProjectPath) : null}
            projectPicker={(trigger) => (
              <ProjectScopePopover
                trigger={trigger}
                onChangeTarget={handleChangeTarget}
                isHome={draft.target.kind === "home"}
                activeProjectPath={scopeProjectPath}
                disabled={draft.promoting}
                side="bottom"
                align="center"
              />
            )}
            onStartWithoutProject={handleStartWithoutProject}
            workspaceId={sessionWorkspaceId}
          />
        )}
      </div>
    </div>
  );
}

/** Local instant-feedback state for a submit that's mid-materialise. */
interface DraftPendingState {
  text: string;
  images: UserMessageImage[];
  phase: MaterializePhase | "checking-provider";
  /** Device the thread is being set up on, for the status line. */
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

/**
 * The just-sent conversation, rendered the instant the user submits so
 * the composer never sits dead through the multi-second workspace +
 * session bring-up. Shows the sent user bubble (with `data:` URL
 * thumbnails) above a shimmering status line that advances through the
 * real materialize phases, with the (cleared) composer pinned below —
 * the same column geometry as the live pane, so the hand-off to the real
 * `AgentChatPane` is flicker-free.
 */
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
  // The live pane sits inside a frame — the pane container's 1px padding
  // plus the pane's 1px border on desktop, the border alone on a phone.
  // Inset by the same amount, the docked composer and the sent bubble
  // land where the pane will draw them, so the hand-off moves nothing.
  const mobile = useMobileLayout();
  return (
    <div className={cn("flex h-full w-full flex-col", mobile ? "p-px" : "p-0.5")}>
      {/* Both-edges gutter so the column stays concentric with the pane
          (and with the composer below) once this view can scroll. */}
      <div className="flex-1 min-h-0 overflow-y-auto [scrollbar-gutter:stable_both-edges]">
        {/* Fades in (opacity only) as the landing gives way, so the swap
            reads as the composer settling rather than a cut. */}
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
      {/* The composer owns its own column rails (see chat-column.ts) and
          its bottom gap, and AgentChatPane docks it flush the same way. Sent,
          it rests as the pane's does (no scope row), so the box sits at the
          same height before and after the hand-off. */}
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
