import { useEffect } from "react";
import { create } from "zustand";
import { createJSONStorage, persist, type StateStorage } from "zustand/middleware";
import {
  capabilityDefaults,
  defaultModelId,
} from "@/lib/agent-chat/capability-defaults";
import {
  AUTOMATIC_PROVIDER_ORDER,
  NEW_CHAT_SETTING_KEYS,
  firstUsableProvider,
  isAutomaticNewChatProvider,
  providerKnownUsable,
  resolveNewChatModelDefaults,
} from "@/lib/agent-chat/new-chat-defaults";
import { normalizeChatModeForProvider } from "@/lib/agent-chat/mode-compatibility";
import { useProviderHealth } from "@/stores/provider-health-store";
import { useProviderAccounts } from "@/stores/provider-accounts-store";
import { useChatGptStore } from "@/stores/chatgpt-store";
import { getNewChatCheckout, useSettingsStore } from "@/stores/settings-store";
import { useAppStore } from "@/stores/app-store";
import { discardStagedImage } from "@/lib/agent-chat/image-staging";
import {
  useAgentChatStore,
  type ChatMode,
} from "@/stores/agent-chat-store";
import {
  selectCapabilities,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";
import type { AgentChatProviderKind } from "@/tauri/types";
import { randomUUID } from "@/lib/uuid";
import { isHostedOrigin } from "@/remote/hosted";
import { hostedDraftKey } from "@/remote/client-view";
import { scopeHostedComposerDrafts } from "@/lib/agent-chat/composer-draft-backup";

export type DraftId = string & { readonly __brand: "DraftId" };

export type DraftTarget =
  | { kind: "home" }
  | { kind: "project"; projectPath: string }
  | { kind: "existing_workspace"; workspaceId: string };

export interface ChatDraft {
  draftId: DraftId;
  createdAt: string;
  target: DraftTarget;
  provider: AgentChatProviderKind;
  model: string | null;
  bootstrapModel?: boolean;
  automaticProvider?: boolean;
  effort: string | null;
  contextWindow: string | null;
  serviceTier?: string;
  permissionMode: string | null;
  mode: ChatMode;
  inputDraft: string;
  threadId: string;
  promotedTo: {
    workspaceId: string;
    paneId: string;
    threadId: string;
  } | null;
  materializedTo: {
    workspaceId: string;
    paneId: string;
    threadId: string;
  } | null;
  promoting: boolean;
  lastSendError: string | null;
  manualPromptRequired?: boolean;
  lockedToHome?: boolean;
  checkoutMode?: "current" | "worktree";
  worktreeName?: string;
  baseBranch?: string;
  importedHistoryThreadId?: string;
  hostId?: number | null;
}

export interface ChatDraftStore {
  draftsById: Record<DraftId, ChatDraft>;
  activeHomeDraftId: DraftId | null;
  projectDraftIdByPath: Record<string, DraftId>;
  activeDraftId: DraftId | null;

  getOrCreateHomeDraft: (opts?: { lockedToHome?: boolean }) => ChatDraft;
  getOrCreateProjectDraft: (projectPath: string) => ChatDraft;
  openImportedHistoryDraft: (threadId: string, prompt: string) => void;
  saveWorkspacePrompt: (workspaceId: string, prompt: string, commandDelivered: boolean) => DraftId;

  setActiveDraft: (draftId: DraftId | null) => void;

  updateDraftTarget: (draftId: DraftId, target: DraftTarget) => void;
  updateDraftConfig: (
    draftId: DraftId,
    config: Partial<
      Pick<
        ChatDraft,
        | "provider"
        | "model"
        | "effort"
        | "contextWindow"
        | "serviceTier"
        | "permissionMode"
        | "mode"
        | "checkoutMode"
        | "worktreeName"
        | "baseBranch"
        | "hostId"
        | "lockedToHome"
      >
    >,
    options?: { automatic?: boolean },
  ) => void;
  updateDraftInput: (draftId: DraftId, input: string) => void;

  markPromoting: (draftId: DraftId) => void;
  markMaterialized: (
    draftId: DraftId,
    materializedTo: NonNullable<ChatDraft["materializedTo"]>,
  ) => void;
  markPromoted: (
    draftId: DraftId,
    promotedTo: NonNullable<ChatDraft["promotedTo"]>,
  ) => void;
  markSendFailed: (draftId: DraftId, error: string) => void;
  markManualPromptRequired: (draftId: DraftId) => void;
  markPromptRetained: (draftId: DraftId) => void;
  clearSendError: (draftId: DraftId) => void;

  discardDraft: (draftId: DraftId) => void;
  clearDraft: (draftId: DraftId) => void;
  applyNewChatDefaults: (onProviders?: ReadonlySet<AgentChatProviderKind>) => void;
  clearDraftsForProject: (projectPath: string, homeDir: string | null) => void;
}

const STORAGE_KEY = "codemux:chat-drafts:v1";
const STORAGE_VERSION = 3;

function newDraftId(): DraftId {
  return randomUUID() as DraftId;
}

function newThreadId(): string {
  return randomUUID();
}

/** A draft is reusable by `getOrCreate*Draft` only when it has never
 *  been sent (no `promotedTo`), never reached the workspace+pane stage
 *  of a materialise (no `materializedTo`), and isn't currently mid-
 *  flight (`promoting === false`). The combined gate matters because:
 *
 *  - `promotedTo` set → already a real workspace, the user is asking
 *     for a NEW chat.
 *  - `materializedTo` set without `promotedTo` → partial materialise
 *     left an orphan workspace; the user can recover it by clicking
 *     that workspace in the sidebar (AgentChatPane mount-effect handles
 *     the recovery), but `+` should give them a fresh slate.
 *  - `promoting === true` without resolution → a previous send hung or
 *     was interrupted; reusing renders a permanently-greyed composer
 *     because Send is disabled iff `draft.promoting`. Drafts can land
 *     in this state across an app restart since `promoting` is
 *     persisted via the zustand persist middleware.
 */
function isReusableDraft(draft: ChatDraft | undefined): draft is ChatDraft {
  if (!draft) return false;
  return (
    draft.promotedTo === null &&
    draft.materializedTo === null &&
    !draft.promoting
  );
}

export function chatDraftHasUserContent(
  draft: ChatDraft | null | undefined,
  attachmentCount = 0,
): boolean {
  return !!draft && (!!draft.importedHistoryThreadId || draft.inputDraft.trim().length > 0 || attachmentCount > 0);
}

function liveDraftAttachmentCount(draft: ChatDraft): number {
  return (
    useAgentChatStore.getState().threads[draft.threadId]?.stagedAttachments
      .length ?? 0
  );
}

function draftHasLiveUserContent(draft: ChatDraft | undefined): boolean {
  return !!draft && chatDraftHasUserContent(draft, liveDraftAttachmentCount(draft));
}

function discardDraftRuntime(draft: ChatDraft): void {
  const chat = useAgentChatStore.getState();
  const attachments = chat.threads[draft.threadId]?.stagedAttachments ?? [];
  for (const attachment of attachments) {
    if (attachment.stagedImage) {
      discardStagedImage(attachment.stagedImage.path);
    }
  }
  chat.resetThread(draft.threadId);
}

const AGENT_CONFIG_KEYS = [
  "provider",
  "model",
  "effort",
  "contextWindow",
  "serviceTier",
  "permissionMode",
  "mode",
] as const satisfies ReadonlyArray<keyof ChatDraft>;

type NewChatConfig = Pick<
  ChatDraft,
  | "provider"
  | "model"
  | "bootstrapModel"
  | "automaticProvider"
  | "effort"
  | "contextWindow"
  | "serviceTier"
  | "permissionMode"
  | "checkoutMode"
>;

function newChatConfig(): NewChatConfig {
  const choice = resolveNewChatModelDefaults();
  const defaults = capabilityDefaults(choice.provider, choice.model);
  const settings = useSettingsStore.getState().settings;
  const savedModel =
    settings[NEW_CHAT_SETTING_KEYS.provider] === choice.provider
      ? settings[NEW_CHAT_SETTING_KEYS.model]
      : null;
  const roster = selectCapabilities(
    useProviderCapabilities.getState(),
    choice.provider,
  )?.models;
  return {
    provider: choice.provider,
    model: defaults.model,
    bootstrapModel: !savedModel && !roster?.length,
    automaticProvider: isAutomaticNewChatProvider(),
    effort: choice.effort ?? defaults.effort,
    contextWindow: defaults.contextWindow,
    serviceTier: "default",
    permissionMode: defaults.permissionMode,
    checkoutMode: getNewChatCheckout(),
  };
}

function makeDraft(
  target: DraftTarget,
  opts: { lockedToHome?: boolean } = {},
): ChatDraft {
  return {
    ...newChatConfig(),
    draftId: newDraftId(),
    createdAt: new Date().toISOString(),
    target,
    mode: "default",
    inputDraft: "",
    threadId: newThreadId(),
    promotedTo: null,
    materializedTo: null,
    promoting: false,
    lastSendError: null,
    lockedToHome: opts.lockedToHome ?? false,
    worktreeName: "",
    baseBranch: "",
    hostId: null,
  };
}

const PERSIST_DEBOUNCE_MS = 300;

/** Debounced storage wrapper used by the persist middleware.
 *  Debouncing keeps every keystroke from hitting localStorage on Tauri
 *  webviews where sync I/O briefly blocks the render thread. Reads are
 *  pass-through — only writes are coalesced. */
function createDebouncedLocalStorage(): StateStorage {
  if (typeof window === "undefined") {
    const mem = new Map<string, string>();
    return {
      getItem: (name) => mem.get(name) ?? null,
      setItem: (name, value) => {
        mem.set(name, value);
      },
      removeItem: (name) => {
        mem.delete(name);
      },
    };
  }

  let pending: { name: string; value: string } | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const flush = () => {
    if (!pending) return;
    try {
      window.localStorage.setItem(pending.name, pending.value);
    } catch (err) {
      console.error("[chat-draft-store] localStorage write failed:", err);
    }
    pending = null;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
  };

  if (typeof window.addEventListener === "function") {
    window.addEventListener("beforeunload", flush);
    // Mobile browsers can freeze a page without unloading it, including
    // between the last keypress and the debounced write.
    window.addEventListener("pagehide", flush);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "hidden") flush();
    });
  }

  return {
    getItem: (name) => {
      flush();
      try {
        return window.localStorage.getItem(name);
      } catch {
        return null;
      }
    },
    setItem: (name, value) => {
      pending = { name, value };
      if (timer) clearTimeout(timer);
      timer = setTimeout(flush, PERSIST_DEBOUNCE_MS);
    },
    removeItem: (name) => {
      pending = null;
      if (timer) {
        clearTimeout(timer);
        timer = null;
      }
      try {
        window.localStorage.removeItem(name);
      } catch {}
    },
  };
}

const debouncedStorage = createDebouncedLocalStorage();

export const useChatDraftStore = create<ChatDraftStore>()(
  persist(
    (set, get) => ({
      draftsById: {},
      activeHomeDraftId: null,
      projectDraftIdByPath: {},
      activeDraftId: null,

      getOrCreateHomeDraft: (opts = {}) => {
        const state = get();
        const existingId = state.activeHomeDraftId;
        let discardedEmptyDraft: ChatDraft | null = null;
        if (existingId) {
          const existing = state.draftsById[existingId];
          if (
            isReusableDraft(existing) &&
            !draftHasLiveUserContent(existing) &&
            !!existing.lockedToHome === !!opts.lockedToHome
          ) {
            return existing;
          }
          if (isReusableDraft(existing) && !draftHasLiveUserContent(existing)) {
            discardedEmptyDraft = existing;
          }
        }
        const draft = makeDraft({ kind: "home" }, opts);
        const nextDraftsById = { ...state.draftsById };
        if (discardedEmptyDraft) {
          delete nextDraftsById[discardedEmptyDraft.draftId];
          discardDraftRuntime(discardedEmptyDraft);
        }
        set({
          draftsById: { ...nextDraftsById, [draft.draftId]: draft },
          activeHomeDraftId: draft.draftId,
          ...(discardedEmptyDraft && state.activeDraftId === discardedEmptyDraft.draftId
            ? { activeDraftId: draft.draftId }
            : {}),
        });
        return draft;
      },

      getOrCreateProjectDraft: (projectPath) => {
        const state = get();
        const existingId = state.projectDraftIdByPath[projectPath];
        if (existingId) {
          const existing = state.draftsById[existingId];
          if (isReusableDraft(existing) && !draftHasLiveUserContent(existing)) {
            return existing;
          }
        }
        const draft = makeDraft({ kind: "project", projectPath });
        set({
          draftsById: { ...state.draftsById, [draft.draftId]: draft },
          projectDraftIdByPath: {
            ...state.projectDraftIdByPath,
            [projectPath]: draft.draftId,
          },
        });
        return draft;
      },

      openImportedHistoryDraft: (threadId, prompt) => {
        const draft = {
          ...makeDraft({ kind: "home" }, { lockedToHome: true }),
          importedHistoryThreadId: threadId,
          inputDraft: prompt,
        };
        set((state) => ({
          draftsById: { ...state.draftsById, [draft.draftId]: draft },
          activeDraftId: draft.draftId,
        }));
      },

      saveWorkspacePrompt: (workspaceId, prompt, commandDelivered) => {
        const draft: ChatDraft = {
          ...makeDraft({ kind: "existing_workspace", workspaceId }),
          inputDraft: prompt,
          manualPromptRequired: commandDelivered,
        };
        set((state) => ({
          draftsById: { ...state.draftsById, [draft.draftId]: draft },
        }));
        return draft.draftId;
      },

      setActiveDraft: (draftId) => set({ activeDraftId: draftId }),

      updateDraftTarget: (draftId, target) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          const next: ChatDraft = { ...existing, target };
          const patch: Partial<ChatDraftStore> = {
            draftsById: { ...s.draftsById, [draftId]: next },
          };
          const prevKind = existing.target.kind;
          const nextKind = target.kind;
          if (prevKind !== nextKind || prevKind === "project") {
            const nextProjectMap = { ...s.projectDraftIdByPath };
            if (prevKind === "project") {
              const prevPath = (existing.target as { kind: "project"; projectPath: string })
                .projectPath;
              if (nextProjectMap[prevPath] === draftId) {
                delete nextProjectMap[prevPath];
              }
            }
            if (nextKind === "project") {
              nextProjectMap[(target as { kind: "project"; projectPath: string }).projectPath] =
                draftId;
            }
            patch.projectDraftIdByPath = nextProjectMap;

            if (prevKind === "home" && s.activeHomeDraftId === draftId) {
              patch.activeHomeDraftId = null;
            }
            if (nextKind === "home") {
              patch.activeHomeDraftId = draftId;
            }
          }
          return patch as ChatDraftStore;
        }),

      updateDraftConfig: (draftId, config, options) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          const automaticProvider =
            config.provider && config.provider !== existing.provider &&
            !("model" in config) ? config.provider : null;
          const automaticConfig = automaticProvider
            ? {
                ...capabilityDefaults(automaticProvider, defaultModelId(automaticProvider)),
                bootstrapModel: !selectCapabilities(
                  useProviderCapabilities.getState(),
                  automaticProvider,
                )?.models.length,
              }
            : {};
          return {
            draftsById: {
              ...s.draftsById,
              [draftId]: {
                ...existing,
                ...automaticConfig,
                ...config,
                ...("model" in config
                  ? { bootstrapModel: false }
                  : {}),
                ...(!options?.automatic &&
                AGENT_CONFIG_KEYS.some((key) => key in config)
                  ? { automaticProvider: false }
                  : {}),
              },
            },
          };
        }),

      updateDraftInput: (draftId, input) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          return {
            draftsById: {
              ...s.draftsById,
              [draftId]: { ...existing, inputDraft: input },
            },
          };
        }),

      markPromoting: (draftId) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          return {
            draftsById: {
              ...s.draftsById,
              [draftId]: {
                ...existing,
                promoting: true,
                lastSendError: null,
                manualPromptRequired: false,
              },
            },
          };
        }),

      markMaterialized: (draftId, materializedTo) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          return {
            draftsById: {
              ...s.draftsById,
              [draftId]: { ...existing, materializedTo },
            },
          };
        }),

      markPromoted: (draftId, promotedTo) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          const nextDraft: ChatDraft = {
            ...existing,
            promotedTo,
            promoting: false,
            lastSendError: null,
            manualPromptRequired: false,
          };
          const nextDraftsById = { ...s.draftsById, [draftId]: nextDraft };

          const patch: Partial<ChatDraftStore> = { draftsById: nextDraftsById };
          if (s.activeHomeDraftId === draftId) patch.activeHomeDraftId = null;
          if (existing.target.kind === "project") {
            const path = existing.target.projectPath;
            if (s.projectDraftIdByPath[path] === draftId) {
              const nextMap = { ...s.projectDraftIdByPath };
              delete nextMap[path];
              patch.projectDraftIdByPath = nextMap;
            }
          }
          return patch as ChatDraftStore;
        }),

      markManualPromptRequired: (draftId) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          return {
            draftsById: {
              ...s.draftsById,
              [draftId]: {
                ...existing,
                promoting: false,
                lastSendError: null,
                manualPromptRequired: true,
              },
            },
          };
        }),

      markPromptRetained: (draftId) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          return {
            draftsById: {
              ...s.draftsById,
              [draftId]: {
                ...existing,
                promoting: false,
                lastSendError: null,
                manualPromptRequired: false,
              },
            },
          };
        }),

      markSendFailed: (draftId, error) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          return {
            draftsById: {
              ...s.draftsById,
              [draftId]: {
                ...existing,
                promoting: false,
                lastSendError: error,
                manualPromptRequired: false,
              },
            },
          };
        }),

      clearSendError: (draftId) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing || existing.lastSendError === null) return s;
          return {
            draftsById: {
              ...s.draftsById,
              [draftId]: { ...existing, lastSendError: null },
            },
          };
        }),

      discardDraft: (draftId) => {
        const existing = get().draftsById[draftId];
        if (!existing) return;
        discardDraftRuntime(existing);
        set((s) => {
          const current = s.draftsById[draftId];
          if (!current) return s;
          const nextDrafts = { ...s.draftsById };
          delete nextDrafts[draftId];
          const patch: Partial<ChatDraftStore> = { draftsById: nextDrafts };
          if (s.activeHomeDraftId === draftId) patch.activeHomeDraftId = null;
          if (s.activeDraftId === draftId) patch.activeDraftId = null;
          if (current.target.kind === "project") {
            const path = current.target.projectPath;
            if (s.projectDraftIdByPath[path] === draftId) {
              const nextMap = { ...s.projectDraftIdByPath };
              delete nextMap[path];
              patch.projectDraftIdByPath = nextMap;
            }
          }
          return patch as ChatDraftStore;
        });
      },

      applyNewChatDefaults: (onProviders) =>
        set((s) => {
          const untouched = Object.values(s.draftsById).filter(
            (draft) =>
              isReusableDraft(draft) && !draftHasLiveUserContent(draft) &&
              (!onProviders || onProviders.has(draft.provider)),
          );
          if (untouched.length === 0) return s;
          const config = newChatConfig();
          const draftsById = { ...s.draftsById };
          for (const draft of untouched) {
            draftsById[draft.draftId] = { ...draft, ...config };
          }
          return { draftsById };
        }),

      clearDraft: (draftId) =>
        set((s) => {
          const existing = s.draftsById[draftId];
          if (!existing) return s;
          const nextDrafts = { ...s.draftsById };
          delete nextDrafts[draftId];

          const patch: Partial<ChatDraftStore> = { draftsById: nextDrafts };
          if (s.activeHomeDraftId === draftId) patch.activeHomeDraftId = null;
          if (s.activeDraftId === draftId) patch.activeDraftId = null;
          if (existing.target.kind === "project") {
            const path = existing.target.projectPath;
            if (s.projectDraftIdByPath[path] === draftId) {
              const nextMap = { ...s.projectDraftIdByPath };
              delete nextMap[path];
              patch.projectDraftIdByPath = nextMap;
            }
          }
          return patch as ChatDraftStore;
        }),

      clearDraftsForProject: (projectPath, homeDir) => {
        const state = get();
        const sweepHomeDrafts = homeDir !== null && projectPath === homeDir;
        const matching = Object.values(state.draftsById).filter(
          (d) =>
            (d.target.kind === "project" &&
              d.target.projectPath === projectPath) ||
            (sweepHomeDrafts && d.target.kind === "home"),
        );
        if (matching.length === 0) return;
        for (const draft of matching) {
          if (draft.promotedTo !== null) continue;
          discardDraftRuntime(draft);
        }
        set((s) => {
          const nextDrafts = { ...s.draftsById };
          for (const d of matching) delete nextDrafts[d.draftId];
          const nextProjectMap = { ...s.projectDraftIdByPath };
          delete nextProjectMap[projectPath];
          const patch: Partial<ChatDraftStore> = {
            draftsById: nextDrafts,
            projectDraftIdByPath: nextProjectMap,
          };
          if (sweepHomeDrafts) {
            if (
              s.activeHomeDraftId &&
              matching.some((d) => d.draftId === s.activeHomeDraftId)
            ) {
              patch.activeHomeDraftId = null;
            }
          }
          if (
            s.activeDraftId &&
            matching.some((d) => d.draftId === s.activeDraftId)
          ) {
            patch.activeDraftId = null;
          }
          return patch as ChatDraftStore;
        });
      },
    }),
    {
      name: STORAGE_KEY,
      version: STORAGE_VERSION,
      // The hosted picker selects the desktop before the app is mounted.
      skipHydration: typeof window !== "undefined" && !("__TAURI_INTERNALS__" in window) && isHostedOrigin(),
      storage: createJSONStorage(() => debouncedStorage),
      migrate: (persistedState, version) => {
        if (version < 2) {
          return {
            ...(persistedState as ChatDraftStore),
            draftsById: {},
            activeHomeDraftId: null,
            projectDraftIdByPath: {},
            activeDraftId: null,
          } as ChatDraftStore;
        }
        const state = persistedState as ChatDraftStore & {
          draftsById: Record<DraftId, ChatDraft & { fastMode?: boolean }>;
        };
        return {
          ...state,
          draftsById: Object.fromEntries(Object.entries(state.draftsById ?? {}).map(([id, draft]) => {
            const { fastMode, ...rest } = draft;
            return [id, { ...rest, serviceTier: draft.serviceTier ?? (fastMode ? "fast" : "default") }];
          })),
        } as ChatDraftStore;
      },
      partialize: partializeChatDraftStoreState,
    },
  ),
);

/** Hosted desktops share one web origin. Select the store after pairing,
 * before rendering any composer. LAN and native stores are already separate.
 * The first desktop after an upgrade keeps the old browser's draft store
 * in place, so an earlier prompt is neither lost nor copied to every host. */
export function restoreHostedDrafts(host: string) {
  scopeHostedComposerDrafts(host);
  const { persist, getInitialState } = useChatDraftStore;
  persist.setOptions({
    name: hostedDraftKey("localStorage", STORAGE_KEY, host),
    // A missing key must start empty, even if the module previously read
    // the older unscoped key while the device picker was open.
    merge: (saved) => ({ ...getInitialState(), ...(saved && typeof saved === "object" ? saved : {}) }),
  });
  return persist.rehydrate();
}

export function reseedBootstrapDrafts(): void {
  const capabilities = useProviderCapabilities.getState();
  const appState = useAppStore.getState().appState;
  useChatDraftStore.setState((state) => {
    let draftsById: Record<DraftId, ChatDraft> | null = null;
    for (const draft of Object.values(state.draftsById)) {
      if (draft.promoting || draft.promotedTo || draft.materializedTo) continue;
      if (draft.bootstrapModel !== true) continue;
      if (draft.target.kind === "existing_workspace") {
        const workspaceId = draft.target.workspaceId;
        const workspace = appState?.workspaces.find(
          (w) => w.workspace_id === workspaceId,
        );
        if (!workspace || workspace.host_id != null) continue;
      } else if (draft.hostId != null) {
        continue;
      }
      const roster = selectCapabilities(capabilities, draft.provider)?.models;
      if (!roster?.length) continue;
      const model = roster.find((m) => m.id === draft.model) ?? roster[0];
      const defaults = capabilityDefaults(draft.provider, model.id);
      const effort = draft.effort && (
        model.effort_levels.includes(draft.effort) ||
        model.prompt_injected_effort_levels.includes(draft.effort)
      ) ? draft.effort : defaults.effort;
      const contextWindow = model.context_window_options.some(
        (option) => option.value === draft.contextWindow,
      ) ? draft.contextWindow : defaults.contextWindow;
      draftsById ??= { ...state.draftsById };
      draftsById[draft.draftId] = {
        ...draft,
        model: defaults.model,
        bootstrapModel: false,
        effort,
        contextWindow,
      };
    }
    return draftsById ? { draftsById } : state;
  });
}

export function reseedAutomaticProviderDrafts(): void {
  const slots = useProviderHealth.getState().slots;
  if (AUTOMATIC_PROVIDER_ORDER.some((p) => slots[p].inFlight || slots[p].queuedForce)) return;
  if (!isAutomaticNewChatProvider()) return;
  if (useChatGptStore.getState().status?.phase !== "connected" && !firstUsableProvider()) return;
  const appState = useAppStore.getState().appState;
  const planConnected = useChatGptStore.getState().status?.phase === "connected";
  useChatDraftStore.setState((state) => {
    let draftsById: Record<DraftId, ChatDraft> | null = null;
    let config: NewChatConfig | null = null;
    for (const draft of Object.values(state.draftsById)) {
      if (draft.automaticProvider !== true || !isReusableDraft(draft)) continue;
      if (!planConnected && providerKnownUsable(draft.provider)) continue;
      if (draft.target.kind === "existing_workspace") {
        const workspaceId = draft.target.workspaceId;
        const workspace = appState?.workspaces.find(
          (w) => w.workspace_id === workspaceId,
        );
        if (!workspace || workspace.host_id != null) continue;
      } else if (draft.hostId != null) {
        continue;
      }
      config ??= newChatConfig();
      if (config.provider === draft.provider) continue;
      const { checkoutMode: _checkout, ...providerConfig } = config;
      draftsById ??= { ...state.draftsById };
      draftsById[draft.draftId] = {
        ...draft,
        ...providerConfig,
        mode: normalizeChatModeForProvider(config.provider, draft.mode),
      };
    }
    return draftsById ? { draftsById } : state;
  });
}

/** Keep placeholder drafts in step with the capability roster for the
 *  lifetime of the app shell: once for a roster already restored from
 *  storage, then on every harvest. Drafts on the automatic provider follow
 *  the health probes the same way. */
export function useReseedBootstrapDrafts(): void {
  useEffect(() => {
    reseedBootstrapDrafts();
    reseedAutomaticProviderDrafts();
    const unsubscribeCapabilities = useProviderCapabilities.subscribe(
      reseedBootstrapDrafts,
    );
    const unsubscribeApp = useAppStore.subscribe((state, previous) => {
      if (state.appState !== previous.appState) reseedBootstrapDrafts();
    });
    const unsubscribeHealth = useProviderHealth.subscribe((state, previous) => {
      if (state.slots !== previous.slots) reseedAutomaticProviderDrafts();
    });
    const unsubscribeAccounts = useProviderAccounts.subscribe((state, previous) => {
      if (state.accounts !== previous.accounts || state.defaults !== previous.defaults) {
        reseedAutomaticProviderDrafts();
      }
    });
    return () => {
      unsubscribeCapabilities();
      unsubscribeApp();
      unsubscribeHealth();
      unsubscribeAccounts();
    };
  }, []);
}

export type PersistedChatDraftStoreState = Pick<
  ChatDraftStore,
  | "draftsById"
  | "activeHomeDraftId"
  | "projectDraftIdByPath"
  | "activeDraftId"
>;

export function partializeChatDraftStoreState(
  state: ChatDraftStore,
): PersistedChatDraftStoreState {
  const mappedDraftIds = new Set<DraftId>([
    ...(state.activeHomeDraftId ? [state.activeHomeDraftId] : []),
    ...Object.values(state.projectDraftIdByPath),
  ]);
  const draftsById = Object.fromEntries(
    Object.entries(state.draftsById).filter(([draftId, draft]) => {
      const id = draftId as DraftId;
      return (
        id === state.activeDraftId ||
        mappedDraftIds.has(id) ||
        draft.promoting ||
        draft.materializedTo !== null ||
        draft.lastSendError !== null ||
        draftHasLiveUserContent(draft)
      );
    }),
  ) as Record<DraftId, ChatDraft>;

  return {
    draftsById,
    activeHomeDraftId:
      state.activeHomeDraftId && draftsById[state.activeHomeDraftId]
        ? state.activeHomeDraftId
        : null,
    projectDraftIdByPath: Object.fromEntries(
      Object.entries(state.projectDraftIdByPath).filter(
        ([, draftId]) => draftsById[draftId] !== undefined,
      ),
    ),
    activeDraftId:
      state.activeDraftId && draftsById[state.activeDraftId]
        ? state.activeDraftId
        : null,
  };
}

export function selectActiveDraft(state: ChatDraftStore): ChatDraft | null {
  if (!state.activeDraftId) return null;
  return state.draftsById[state.activeDraftId] ?? null;
}

export function selectDraftForWorkspace(
  state: ChatDraftStore,
  workspaceId: string,
): ChatDraft | null {
  const match = Object.values(state.draftsById).find(
    (d) => d.promotedTo?.workspaceId === workspaceId,
  );
  return match ?? null;
}
