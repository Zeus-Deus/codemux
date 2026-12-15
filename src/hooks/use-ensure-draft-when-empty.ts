import { useEffect, useRef } from "react";
import { selectActiveWorkspaceId, useAppStore, useHomeDir } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { hasAnyPane } from "@/lib/pane-tree";
import { launchAgentChatPane } from "@/lib/agent-chat/launch-pane";
import {
  adoptLocalFallbackActivation,
  noteLocalWorkspaceActivation,
  wasActivatedLocally,
} from "@/lib/local-activation";

function selectEmptyWorkspaceFingerprint(
  s: Parameters<typeof selectActiveWorkspaceId>[0],
): string {
  const app = s.appState;
  if (!app) return "no-app-state";
  const wsId = selectActiveWorkspaceId(s);
  if (!wsId) return "no-active-ws";
  const ws = app.workspaces.find((w) => w.workspace_id === wsId);
  if (!ws) return `ws-missing:${wsId}`;
  const activeSurface = ws.surfaces.find(
    (sf) => sf.surface_id === ws.active_surface_id,
  );
  const hasPane = activeSurface ? hasAnyPane(activeSurface.root) : false;
  const projectRoot = ws.project_root ?? ws.cwd;
  return `${wsId}|${hasPane ? "1" : "0"}|${projectRoot}`;
}

export function useEnsureDraftWhenEmpty() {
  const fingerprint = useAppStore(selectEmptyWorkspaceFingerprint);
  const homeDir = useHomeDir();
  const enableAgentChat = useFeatureFlags((s) => s.enableAgentChat);
  const enableLazyWorkspaceCreation = useFeatureFlags(
    (s) => s.enableLazyWorkspaceCreation,
  );
  const flagsLoaded = useFeatureFlags((s) => s.loaded);
  const activeDraftId = useChatDraftStore((s) => s.activeDraftId);

  const inFlightSpawnRef = useRef<string | null>(null);

  const bootAdoptedRef = useRef(false);

  useEffect(() => {
    if (!flagsLoaded) return;
    if (!enableAgentChat || !enableLazyWorkspaceCreation) return;
    if (activeDraftId) return;

    const storeState = useAppStore.getState();
    const appState = storeState.appState;
    const activeWorkspaceId = selectActiveWorkspaceId(storeState);
    if (!appState) return;

    if (!bootAdoptedRef.current) {
      bootAdoptedRef.current = true;
      if (activeWorkspaceId) {
        noteLocalWorkspaceActivation(activeWorkspaceId);
      }
    }

    adoptLocalFallbackActivation(activeWorkspaceId ?? "");

    const activeWs = appState.workspaces.find(
      (w) => w.workspace_id === activeWorkspaceId,
    );
    if (activeWs) {
      const activeSurface = activeWs.surfaces.find(
        (s) => s.surface_id === activeWs.active_surface_id,
      );
      if (activeSurface && hasAnyPane(activeSurface.root)) return;

      const isProjectWorkspace =
        homeDir !== null &&
        (activeWs.project_root ?? activeWs.cwd) !== homeDir;
      if (isProjectWorkspace) {
        if (!wasActivatedLocally(activeWs.workspace_id)) return;
        if (inFlightSpawnRef.current === activeWs.workspace_id) return;
        inFlightSpawnRef.current = activeWs.workspace_id;
        launchAgentChatPane(activeWs.workspace_id, null, null).catch(
          (err) => {
            console.error(
              "[ensure-draft] failed to auto-spawn agent_chat pane:",
              err,
            );
            inFlightSpawnRef.current = null;
          },
        );
        return;
      }
    }

    const store = useChatDraftStore.getState();
    const draft = store.getOrCreateHomeDraft();
    store.setActiveDraft(draft.draftId);
  }, [
    fingerprint,
    homeDir,
    enableAgentChat,
    enableLazyWorkspaceCreation,
    flagsLoaded,
    activeDraftId,
  ]);
}
