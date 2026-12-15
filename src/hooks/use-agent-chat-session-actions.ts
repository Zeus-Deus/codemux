import { useCallback } from "react";
import { invoke } from "@tauri-apps/api/core";

import { defaultModelForProvider } from "@/components/chat/pickers/ModelPicker";
import { defaultPermissionModeForProvider } from "@/lib/agent-chat/capability-defaults";
import {
  formatProviderError,
  parsePaneAlreadyBound,
} from "@/lib/agent-chat/provider-error";
import { resumeCursorForSession, sessionDisplayTitle } from "@/lib/agent-chat/session-history";
import { toast } from "@/lib/toast";
import { useAgentChatStore } from "@/stores/agent-chat-store";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { useHermes, pickHermesProfile, type HermesProfile } from "@/stores/hermes-store";
import {
  agentChatListMessagesAfter,
  agentChatStartSession,
  agentChatStopSession,
  type AgentChatSessionRecord,
} from "@/tauri/commands";
import type {
  AgentChatProviderKind,
  PaneNodeSnapshot,
} from "@/tauri/types";

type AgentChatPaneNode = Extract<PaneNodeSnapshot, { kind: "agent_chat" }>;

export interface AgentChatSessionActions {
  cwd: string | null;
  provider: AgentChatProviderKind;
  handleSelect: (record: AgentChatSessionRecord) => Promise<void>;
  handleNewChat: () => Promise<void>;
}

function adoptPaneBindingFromError(error: unknown): boolean {
  const claim = parsePaneAlreadyBound(error);
  if (!claim) return false;
  useAgentChatStore.getState().ensureThread(claim.threadId);
  toast.info("Another client is already running a session on this chat pane.");
  return true;
}

/**
 * Shared session-switch orchestration for an agent-chat pane. Extracted
 * from {@link AgentChatPaneHeader} so the per-pane header (split layouts)
 * and the merged title-bar chat tab (GUI chrome) drive resume / new-chat
 * through ONE implementation instead of forking the SDK wiring.
 *
 * The side effect (stop current → hydrate → start with `resume`) lives
 * here because the pane snapshot already carries every input
 * `agent_chat_start_session` needs (`provider`, `cwd`, `pane_id`,
 * `thread_id`). Callers just render a trigger + list around it.
 */
export function useAgentChatSessionActions(
  pane: AgentChatPaneNode,
): AgentChatSessionActions {
  const provider: AgentChatProviderKind = pane.provider ?? "claude";

  const fallbackCwd = useAppStore((s) => {
    if (!s.appState) return null;
    const active = selectActiveWorkspaceId(s);
    const ws = s.appState.workspaces.find((w) => w.workspace_id === active);
    return ws?.cwd ?? null;
  });
  const cwd = pane.cwd ?? fallbackCwd;

  const paneId = pane.pane_id;
  const threadId = pane.thread_id;

  const handleSelect = useCallback(
    async (record: AgentChatSessionRecord) => {
      if (!cwd) {
        toast.error("Cannot resume: no working directory.");
        return;
      }
      if (!record.sdk_session_id) {
        toast.warning(
          "This chat hasn't finished its first turn yet — can't resume.",
        );
        return;
      }
      const targetProvider = record.provider;
      try {
        if (threadId) {
          await agentChatStopSession(provider, threadId).catch(() => {
          });
          useAgentChatStore.getState().resetThread(threadId);
        }
        const newLocalThreadId = (targetProvider === "hermes" || targetProvider === "acp")
          ? record.thread_id
          : `chat-${paneId}-${Date.now()}`;
        try {
          const rows = await agentChatListMessagesAfter(record.thread_id, null);
          if (rows.length > 0) {
            useAgentChatStore
              .getState()
              .hydrateThread(newLocalThreadId, rows, {
                provider: targetProvider,
              });
          }
        } catch (err) {
          console.warn("[agent-chat] hydrate on resume failed:", err);
        }
        const resolvedModel =
          record.model ?? defaultModelForProvider(targetProvider);
        const resolvedMode =
          targetProvider === "opencode"
            ? null
            : (record.permission_mode ??
              defaultPermissionModeForProvider(targetProvider));
        const newThreadId = await agentChatStartSession(
          paneId,
          targetProvider,
          {
            thread_id: newLocalThreadId,
            cwd,
            model: record.model,
            resume_cursor: resumeCursorForSession(record),
            permission_mode: resolvedMode,
            effort: record.effort,
            context_window: record.context_window,
            service_tier: record.service_tier ?? "default",
            additional_directories: [],
            env: null,
            ...(targetProvider === "claude" || targetProvider === "codex"
              ? { extra: { provider_account_from_thread: record.thread_id } }
              : {}),
          },
          threadId,
        );
        const store = useAgentChatStore.getState();
        store.ensureThread(newThreadId);
        store.setModel(newThreadId, resolvedModel);
        store.setEffort(newThreadId, record.effort);
        store.setContextWindow(newThreadId, record.context_window);
        store.setServiceTier(newThreadId, record.service_tier ?? "default");
        if (resolvedMode !== null) {
          store.setPermissionMode(newThreadId, resolvedMode);
        }
        store.setSessionLaunchMode(newThreadId, resolvedMode);
        toast.success(`Reopened "${sessionDisplayTitle(record)}"`);
      } catch (error) {
        if (adoptPaneBindingFromError(error)) return;
        toast.error(`Failed to reopen chat: ${formatProviderError(error)}`);
      }
    },
    [cwd, paneId, threadId, provider],
  );

  const handleNewChat = useCallback(async () => {
    if (!cwd) {
      toast.error("Cannot start a new chat: no working directory.");
      return;
    }
    try {
      if (provider === "hermes" && threadId) await useHermes.getState().restore(threadId);
      const hermesProfile = provider === "hermes"
        ? (threadId ? useHermes.getState().selections[threadId] : undefined)
          ?? pickHermesProfile(await invoke<HermesProfile[]>("hermes_profiles"), cwd)
        : null;
      if (provider === "hermes" && !hermesProfile) {
        throw new Error("Choose a Hermes profile before starting a new chat.");
      }
      if (threadId) {
        await agentChatStopSession(provider, threadId).catch(() => {});
        useAgentChatStore.getState().resetThread(threadId);
      }
      const newLocalThreadId = `chat-${paneId}-${Date.now()}`;
      if (hermesProfile) useHermes.getState().select(newLocalThreadId, cwd, hermesProfile, false);
      if (provider === "acp" && threadId) {
        const { useCustomAcp } = await import("@/stores/custom-acp-store");
        await useCustomAcp.getState().restore(threadId);
        const agentId = useCustomAcp.getState().selections[threadId];
        if (agentId) useCustomAcp.getState().select(newLocalThreadId, agentId);
      }
      const startMode = defaultPermissionModeForProvider(provider);
      const startModel = defaultModelForProvider(provider);
      const newThreadId = await agentChatStartSession(
        paneId,
        provider,
        {
          thread_id: newLocalThreadId,
          cwd,
          model: null,
          resume_cursor: null,
          permission_mode: startMode,
          service_tier: "default",
          additional_directories: [],
          env: null,
          ...(hermesProfile ? { extra: { hermes_profile: hermesProfile } } : {}),
        },
        threadId,
      );
      const store = useAgentChatStore.getState();
      store.ensureThread(newThreadId);
      store.setModel(newThreadId, startModel);
      if (startMode !== null) {
        store.setPermissionMode(newThreadId, startMode);
      }
      store.setServiceTier(newThreadId, "default");
      store.setSessionLaunchMode(newThreadId, startMode);
    } catch (error) {
      if (adoptPaneBindingFromError(error)) return;
      toast.error(`Failed to start new chat: ${formatProviderError(error)}`);
    }
  }, [cwd, paneId, threadId, provider]);

  return { cwd, provider, handleSelect, handleNewChat };
}
