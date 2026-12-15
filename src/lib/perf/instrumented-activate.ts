import { activateWorkspace } from "@/tauri/commands";
import { useAppStore, selectActiveWorkspaceId } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import {
  abandonInteraction,
  beginInteraction,
  mark,
  NO_INTERACTION,
} from "./interaction-trace";

const PENDING_ACTIVATION_TIMEOUT_MS = 5_000;

let pendingTimeout: ReturnType<typeof setTimeout> | null = null;

let activationSeq = 0;

function armPendingTimeout(workspaceId: string): void {
  if (pendingTimeout !== null) clearTimeout(pendingTimeout);
  pendingTimeout = setTimeout(() => {
    pendingTimeout = null;
    useAppStore.getState().clearPendingActivation(workspaceId);
  }, PENDING_ACTIVATION_TIMEOUT_MS);
}

function disarmPendingTimeout(): void {
  if (pendingTimeout === null) return;
  clearTimeout(pendingTimeout);
  pendingTimeout = null;
}

/**
 * The one workspace-activation path. Every surface that navigates to a
 * workspace routes through here, so selection is optimistic, traced and
 * draft-clearing everywhere instead of only on the sidebar.
 *
 * Order matters: the pending id
 * is written synchronously, in the click's own task, before the IPC is fired.
 * That single store write is what paints — the sidebar highlight flips and
 * `WorkspaceMain`/`PaneContainer` mount the target pane from workspace data
 * the renderer already holds, without waiting for the snapshot round trip.
 * Selection therefore stays urgent work: no `startTransition` wrapper (the
 * old one deferred nothing, since the callback performed no state update).
 *
 * Returns the invoke promise so callers can sequence work after the backend
 * has actually switched. It REJECTS on failure — the optimistic selection has
 * already been rolled back by then, and fire-and-forget callers are expected
 * to attach their own `.catch`, exactly as they did with the raw command.
 */
export function activateWorkspaceInteraction(workspaceId: string): Promise<void> {
  const draftStore = useChatDraftStore.getState();
  const dismissedDraftId = draftStore.activeDraftId;
  const phone = typeof document !== "undefined" && document.documentElement.dataset.mobile
    ? useMobileNavigationStore.getState() : null;
  draftStore.setActiveDraft(null);
  const repaints = selectActiveWorkspaceId(useAppStore.getState()) !== workspaceId;
  const seq = ++activationSeq;
  useAppStore.getState().beginPendingActivation(workspaceId);
  // The phone's workspace list covers the selected pane. Reveal it on
  // the same optimistic turn, including selections made in the palette.
  phone?.setHome(false);
  armPendingTimeout(workspaceId);
  const interaction = repaints
    ? beginInteraction("workspace-switch", { target: workspaceId })
    : NO_INTERACTION;
  mark(interaction, "click");
  mark(interaction, "invoke-start");
  return activateWorkspace(workspaceId).then(
    () => {
      mark(interaction, "invoke-returned");
    },
    (error: unknown) => {
      const store = useAppStore.getState();
      if (seq === activationSeq && store.pendingActiveWorkspaceId === workspaceId) {
        disarmPendingTimeout();
        store.clearPendingActivation(workspaceId);
        const drafts = useChatDraftStore.getState();
        if (
          dismissedDraftId !== null &&
          drafts.activeDraftId === null &&
          drafts.draftsById[dismissedDraftId] !== undefined
        ) {
          drafts.setActiveDraft(dismissedDraftId);
        }
        if (phone?.home && (drafts.activeDraftId === null || drafts.activeDraftId === dismissedDraftId)) {
          phone.setHome(true);
        }
      }
      abandonInteraction(interaction);
      throw error;
    },
  );
}
