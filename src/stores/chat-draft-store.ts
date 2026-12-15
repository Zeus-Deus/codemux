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

/** Branded draft identifier. Assigned via `randomUUID()`. */
export type DraftId = string & { readonly __brand: "DraftId" };

/** Where a draft materialises on first send. */
export type DraftTarget =
  | { kind: "home" }
  | { kind: "project"; projectPath: string }
  | { kind: "existing_workspace"; workspaceId: string };

/** A client-side chat session that has not yet materialised a workspace. */
export interface ChatDraft {
  draftId: DraftId;
  createdAt: string;
  target: DraftTarget;
  provider: AgentChatProviderKind;
  model: string | null;
  /** True only for an automatic model seeded before capabilities loaded.
   *  Explicit picks clear this persisted marker. Missing means a legacy
   *  draft of unknown provenance, whose model must be preserved. */
  bootstrapModel?: boolean;
  /** True while the provider is the automatic new-chat pick rather than
   *  the user's: no default is saved and nobody has picked a provider or
   *  model on this draft. Such a draft follows the health probes to the
   *  first ready agent (`reseedAutomaticProviderDrafts`). */
  automaticProvider?: boolean;
  effort: string | null;
  contextWindow: string | null;
  serviceTier?: string;
  permissionMode: string | null;
  /** Composer mode pill carried through draft → slice on materialise.
   *  `default` renders no pill. Drafts can pre-select a mode before
   *  the session exists; materialise applies the mode-specific
   *  session config (for `plan` that's `permission_mode: "plan"`). */
  mode: ChatMode;
  inputDraft: string;
  /** Pre-minted thread id passed to `agent_chat_start_session` on
   *  materialise. Sharing the id with the real session means the
   *  in-memory transcript slice (keyed by thread id) does not need to
   *  migrate when the draft promotes, so there is no visual flicker. */
  threadId: string;
  /** Set once materialise-and-send succeeds. The entry lingers in
   *  `draftsById` for a short grace period so any in-flight UI can
   *  observe the promotion before cleanup. */
  promotedTo: {
    workspaceId: string;
    paneId: string;
    threadId: string;
  } | null;
  /** Set once the workspace + pane resources have been created on the
   *  backend, BEFORE the session-start step. Distinct from `promotedTo`,
   *  which only fires on full success. If `start_session` or `send_turn`
   *  fail, this stays set while `promotedTo` stays null — that's the
   *  signal AgentChatPane uses to recover an orphaned partial
   *  materialise: adopt the pre-minted thread id, start the session it
   *  needs, then complete the promotion.
   *
   *  Cleared by `clearDraft`. */
  materializedTo: {
    workspaceId: string;
    paneId: string;
    threadId: string;
  } | null;
  /** Non-null while materialise-and-send is in flight. */
  promoting: boolean;
  /** Last materialise-and-send error, surfaced as an inline retry
   *  affordance on the composer. Cleared on next successful send. */
  lastSendError: string | null;
  /** A terminal received a preset command but not this draft's prompt.
   *  The prompt remains here for manual entry if the agent becomes ready. */
  manualPromptRequired?: boolean;
  /** When `true`, this draft was created by an explicit user action
   *  (clicking the sidebar "New agent" button) and should NOT be
   *  auto-redirected to the active project workspace by the mount-
   *  time seed effect or the submit-time salvage in `DraftChatSurface`.
   *
   *  The auto-redirect exists to help the *implicit* empty-state
   *  path (`useEnsureDraftWhenEmpty`) — it mirrors the sidebar context
   *  so a fresh empty workspace lands on something useful. But for
   *  explicit "New agent" clicks the tooltip promises "New chat in
   *  home directory", so the redirect would lie to the user.
   *
   *  Optional + defaults to `false` so older persisted drafts
   *  deserialize unchanged. */
  lockedToHome?: boolean;
  /** Thread Scope redesign — where the agent should work relative to
   *  the target project. `"current"` sends into the project's existing
   *  checkout; `"worktree"` (default for new drafts) defers creation of a
   *  fresh git worktree to submit time (`materializeAndSend`), named
   *  either from `worktreeName` (if set) or auto-derived from the
   *  first message / a random fallback. Irrelevant for `target.kind
   *  === "home"` drafts (no project, nothing to branch off of).
   *
   *  Optional + defaults to `"current"` via read-site fallbacks so
   *  older persisted drafts deserialize unchanged. */
  checkoutMode?: "current" | "worktree";
  /** User-typed worktree name for a deferred `"worktree"` checkout.
   *  Empty string (the default) means "auto-name at submit time" —
   *  see `checkoutMode`. Optional, defaults to `""`. */
  worktreeName?: string;
  /** Base branch the Thread Scope branch control is pointed at. Also
   *  doubles as the best-effort display of "the project's current
   *  checked-out branch" while `checkoutMode === "current"` (see
   *  `ThreadScopeRow`) — picking a DIFFERENT branch while on
   *  `"current"` flips `checkoutMode` to `"worktree"` with that pick
   *  as the base, since silently repointing the user's real checkout
   *  would be destructive. Optional, defaults to `""` (picker seeds
   *  it once branches load, mirroring the branch popover's
   *  main/master/first-branch heuristic). */
  baseBranch?: string;
  /** Device (`HostView.id`) the first send creates the thread on; null =
   *  this device. Ignored for `existing_workspace` targets, whose own
   *  `host_id` decides. Optional so older persisted drafts deserialize
   *  unchanged. */
  /** Imported conversation to carry into this new chat's first turn. */
  importedHistoryThreadId?: string;
  hostId?: number | null;
}

export interface ChatDraftStore {
  draftsById: Record<DraftId, ChatDraft>;
  activeHomeDraftId: DraftId | null;
  projectDraftIdByPath: Record<string, DraftId>;
  /** Draft currently rendered in the main pane area, if any. */
  activeDraftId: DraftId | null;

  // Slot lookup / creation
  /** Look up the singleton home draft, or create one. When called
   *  with `{ lockedToHome: true }` (explicit "New agent" click from
   *  the sidebar), any existing pristine home draft is discarded
   *  and a freshly-flagged one returned — reusing a draft created
   *  by the implicit empty-state path would let the auto-redirect
   *  effect have already kicked in. */
  getOrCreateHomeDraft: (opts?: { lockedToHome?: boolean }) => ChatDraft;
  getOrCreateProjectDraft: (projectPath: string) => ChatDraft;
  openImportedHistoryDraft: (threadId: string, prompt: string) => void;
  /** Keep a terminal launch's exact unsent prompt beside its workspace. */
  saveWorkspacePrompt: (workspaceId: string, prompt: string, commandDelivered: boolean) => DraftId;

  // Active-draft selection
  setActiveDraft: (draftId: DraftId | null) => void;

  // Mutations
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
    /** `automatic` marks a correction the app made (healing a value the
     *  provider no longer supports), not the user's choice, so the draft
     *  keeps following the automatic provider. */
    options?: { automatic?: boolean },
  ) => void;
  updateDraftInput: (draftId: DraftId, input: string) => void;

  // Promotion lifecycle
  markPromoting: (draftId: DraftId) => void;
  /** Records the backend resources created by materialize step 2
   *  (workspace + pane). Called BEFORE the session-start step, so that
   *  if start_session or send_turn fail later, AgentChatPane can find
   *  the partial materialise on click-into-workspace and finish it. */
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

  // Removal
  /** Permanently discard an unsent draft and its in-memory attachment
   *  slice. Unlike `clearDraft` (the post-promotion metadata cleanup),
   *  this also releases staged image files because no real thread will
   *  inherit them. */
  discardDraft: (draftId: DraftId) => void;
  clearDraft: (draftId: DraftId) => void;
  /** Re-seed every untouched draft (no text, no attachments, not sent)
   *  from the current new-chat settings, so changing the default in
   *  Settings shows up in the composer that is already open. `onProviders`
   *  limits it to untouched drafts on those providers (one just turned off
   *  in Settings → Providers), leaving other untouched picks alone. */
  applyNewChatDefaults: (onProviders?: ReadonlySet<AgentChatProviderKind>) => void;
  /** When `projectPath === homeDir`, also sweeps home-target
   *  drafts so closing the sidebar's Home group clears the draft
   *  that would otherwise respawn on next "+" click. Pass `null`
   *  for `homeDir` to skip the home-draft sweep (e.g. in tests or
   *  early-boot before the cache hydrates). */
  clearDraftsForProject: (projectPath: string, homeDir: string | null) => void;
}

const STORAGE_KEY = "codemux:chat-drafts:v1";
// v2 — Context-window default flip: drafts created under v1 may carry
// the pre-flip `contextWindow: "200k"` seed. On v1→v2 we drop the
// persisted draft set so the next `getOrCreate*Draft` call re-seeds
// from the current `capabilityDefaults` (1M on multi-option models).
// v3 preserves draft contents while migrating the legacy Fast flag to a tier.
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

/** Whether the user has put meaningful work into a draft. Provider/model,
 *  permission and checkout choices are ambient defaults and deliberately do
 *  not count; text and attachments are the things a user expects to find
 *  again after leaving the composer. */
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

/** Release runtime-only state owned by an unsent draft. This must never run
 *  for the delayed post-promotion cleanup: the real thread deliberately
 *  inherits the same pre-minted thread id and slice. */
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

/** Draft fields the composer's agent controls set. */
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
  // The user's Settings → Agent → New chats choice (Claude on its default
  // model when unset), then fully configured from the capabilities store:
  // the model's `default_effort` unless a saved effort applies, its
  // default context-window option and the provider's default permission
  // mode. Drafts entering the composer with non-null effort/contextWindow
  // means the Effort and ContextWindow pickers render from minute zero —
  // and the slice materialize seeds inherits the same values, so pickers
  // stay visible post-first-send too (Stage C Effort-lock fix).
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
    // SSR / test harness fallback — straight through to an in-memory map.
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
      // Flush any pending write so a same-tick read reflects it.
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
      } catch {
        // Ignore — nothing to undo.
      }
    },
  };
}

/** Singleton debounced storage. Reusing one instance preserves the
 *  pending-write state across calls made by the persist middleware. */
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
          // Reuse only an EMPTY draft whose home-lock semantics still
          // match. Invested drafts stay alive in draftsById so their sidebar
          // row can reopen them; the home slot moves to a fresh session.
          if (
            isReusableDraft(existing) &&
            !draftHasLiveUserContent(existing) &&
            !!existing.lockedToHome === !!opts.lockedToHome
          ) {
            return existing;
          }
          // A lock mismatch can leave behind a pristine implicit home draft.
          // It has no user work to preserve and would never earn a sidebar
          // row, so remove it immediately instead of waiting for persistence
          // compaction.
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
          // A project slot is only reusable while it is empty. Once the user
          // types or attaches context, "new agent" means a genuinely new
          // draft; the invested session remains reachable from the sidebar.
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
          // Move the slot pointer when the target kind changes.
          const prevKind = existing.target.kind;
          const nextKind = target.kind;
          if (prevKind !== nextKind || prevKind === "project") {
            const nextProjectMap = { ...s.projectDraftIdByPath };
            // Remove stale project mapping for the old target.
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
          // A provider-only switch chooses its automatic default. A model
          // field is an explicit pick, even if its id equals the fallback.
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
                // Any agent setting the user changes pins the draft:
                // following the probes to another provider would
                // replace it with that provider's defaults.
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

          // Clear from slots so a follow-up click creates a fresh draft.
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
        // A promoted draft is only a metadata leftover awaiting the delayed
        // post-send cleanup — its pre-minted thread id and slice now belong to
        // the real pane, so releasing that runtime state would wipe a live
        // conversation. Drop the entry, keep the thread.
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
            // The single home slot points into draftsById. If its
            // draft was swept above, clear the slot pointer too.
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
          // Wipe draft state. Drafts are ephemeral — any that existed
          // under v1 were either (a) not yet sent, in which case the
          // user can re-type, or (b) already promoted, in which case
          // the real workspace lives in the backend state and doesn't
          // need this client-side record anymore.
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

/** Hydrate confirmed automatic local drafts once a roster becomes available.
 *  A model id cannot tell a bootstrap seed from an explicit or legacy pick.
 *  Device drafts keep their native defaults because this catalog describes
 *  only this computer's CLI, not the device that will launch the thread. */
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
        // Until the workspace hydrates, its execution device is unknown.
        if (!workspace || workspace.host_id != null) continue;
      } else if (draft.hostId != null) {
        continue;
      }
      const roster = selectCapabilities(capabilities, draft.provider)?.models;
      if (!roster?.length) continue;
      const model = roster.find((m) => m.id === draft.model) ?? roster[0];
      const defaults = capabilityDefaults(draft.provider, model.id);
      // New-chat settings can seed an effort before capabilities arrive.
      // Keep supported choices while filling the missing bootstrap values.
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

/** Move drafts still on the automatic provider to the one new chats would
 *  start on now, once the health probes have settled. A first-run draft is
 *  seeded before any probe answers, so without this it would stay on the
 *  fallback even when that agent turns out not to be installed. Drafts the
 *  user picked a provider or model on are left alone, and so are device
 *  drafts: the probes describe this computer only. So is a draft already on
 *  an agent the probes found usable: opening the model picker probes every
 *  agent, and a higher-ranked one answering must not swap the agent the
 *  composer already shows. A connected ChatGPT plan still moves it, since
 *  connecting is the user's own choice of Codex. */
export function reseedAutomaticProviderDrafts(): void {
  const slots = useProviderHealth.getState().slots;
  // Moving on a partial answer could hop twice (to a later agent, then
  // back to an earlier one), so wait for every probe in flight.
  if (AUTOMATIC_PROVIDER_ORDER.some((p) => slots[p].inFlight || slots[p].queuedForce)) return;
  if (!isAutomaticNewChatProvider()) return;
  // Only move towards an agent the probes found usable. With nothing known
  // (an app start, before any probe) the automatic pick is the blind
  // fallback, and moving a draft there would just undo the last move.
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
      // The checkout choice is not provider-specific; keep the user's.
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
    // A signed-in default account can make a signed-out CLI usable.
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

/** Persist only sessions that still have a way back: the currently active or
 *  mapped empty draft, an invested draft, or an interrupted promotion that
 *  must remain recoverable. Empty unmapped sessions are implementation
 *  leftovers and otherwise accumulate forever. */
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

/** Selector helpers — colocated so call sites do not reinvent them. */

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
