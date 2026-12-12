import { useMemo, type ReactNode } from "react";
import { useShallow } from "zustand/react/shallow";
import { useAppStore } from "@/stores/app-store";
import type { WorkspaceSnapshot } from "@/tauri/types";
import { TranscriptCacheProvider } from "./transcript-cache";
import { TranscriptBindingContext, transcriptCacheBinding, transcriptCacheBindings } from "./transcript-cache-binding";

// Pane status and port deltas preserve the immutable workspace list. Reuse
// its keys across those updates without keeping old snapshots alive.
const keysByWorkspaces = new WeakMap<readonly WorkspaceSnapshot[], string[]>();

function bindingKeys(workspaces: readonly WorkspaceSnapshot[]): string[] {
  const cached = keysByWorkspaces.get(workspaces);
  if (cached) return cached;
  const keys = workspaces.flatMap((workspace) =>
    transcriptCacheBindings(workspace).map((binding) => binding.key));
  keysByWorkspaces.set(workspaces, keys);
  return keys;
}

/** Generic, light shell: do not import ChatTranscript/MessageList here. They
 * must remain behind AgentChatPane's existing lazy import for startup. */
export function WorkspaceTranscriptCache({ workspace, enabled, children }: {
  workspace: WorkspaceSnapshot;
  enabled: boolean;
  children: ReactNode;
}) {
  const key = enabled ? transcriptCacheBinding(workspace)?.key : null;
  // Subscribe to binding identities, not fresh snapshot objects or messages.
  // Hidden deletion/conversion/rebinding evicts without visiting that workspace.
  // Selection can be an editor/browser/split while other chat tabs stay valid.
  const validKeys = useAppStore(useShallow((state) =>
    enabled && state.appState ? bindingKeys(state.appState.workspaces) : [],
  ));
  const binding = useMemo(() => key ? transcriptCacheBinding(workspace) : null, [key]);
  // Keep child ancestry stable even when caching is disabled, so adding a
  // second tab does not remount a live Composer/session as a side effect.
  return <TranscriptCacheProvider activeKey={binding?.key ?? null} validKeys={validKeys}>
    <TranscriptBindingContext.Provider value={binding}>{children}</TranscriptBindingContext.Provider>
  </TranscriptCacheProvider>;
}
