import { useMemo, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAppStore } from "@/stores/app-store";
import type { WorkspaceSnapshot } from "@/tauri/types";
import { TranscriptCacheProvider } from "./transcript-cache";
import { TranscriptBindingContext, transcriptCacheBinding, transcriptCacheBindings } from "./transcript-cache-binding";

const keysByWorkspaces = new WeakMap<readonly WorkspaceSnapshot[], string[]>();

function bindingKeys(workspaces: readonly WorkspaceSnapshot[]): string[] {
  const cached = keysByWorkspaces.get(workspaces);
  if (cached) return cached;
  const keys = workspaces.flatMap((workspace) =>
    transcriptCacheBindings(workspace).map((binding) => binding.key));
  keysByWorkspaces.set(workspaces, keys);
  return keys;
}

export function WorkspaceTranscriptCache({ workspace, enabled, children }: {
  workspace: WorkspaceSnapshot;
  enabled: boolean;
  children: ReactNode;
}) {
  const key = enabled ? transcriptCacheBinding(workspace)?.key : null;
  const validKeys = useAppStore(useShallow((state) =>
    enabled && state.appState ? bindingKeys(state.appState.workspaces) : [],
  ));
  const binding = useMemo(() => key ? transcriptCacheBinding(workspace) : null, [key]);
  return <TranscriptCacheProvider activeKey={binding?.key ?? null} validKeys={validKeys}>
    <TranscriptBindingContext.Provider value={binding}>{children}</TranscriptBindingContext.Provider>
  </TranscriptCacheProvider>;
}
