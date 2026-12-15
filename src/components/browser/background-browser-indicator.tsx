import { Globe } from "lucide-react";
import { useGuiChrome } from "@/hooks/use-gui-chrome";
import { useActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { useBrowserPeekStore } from "@/stores/browser-peek-store";
import type { AgentBrowserSession, AppStateSnapshot } from "@/tauri/types";

export function selectBackgroundBrowserSession(
  appState: AppStateSnapshot | null | undefined,
  workspaceId: string | null | undefined,
): AgentBrowserSession | null {
  if (!workspaceId) return null;
  const session = appState?.agent_browser_sessions?.find(
    (abs) => abs.workspace_id === workspaceId,
  );
  if (!session) return null;
  if (!session.is_active) return null;
  if (session.pane_id || session.right_panel_docked) return null;
  return session;
}

export function useBackgroundBrowserSession(
  workspaceId: string | null | undefined,
): AgentBrowserSession | null {
  return useAppStore((s) =>
    selectBackgroundBrowserSession(s.appState, workspaceId),
  );
}

export function BackgroundBrowserIndicator({
  workspaceId,
  variant = "chip",
}: {
  workspaceId: string;
  variant?: "chip" | "pane-header";
}) {
  const openPeek = useBrowserPeekStore((s) => s.open);

  if (variant === "pane-header") {
    return (
      <button
        type="button"
        onClick={() => openPeek(workspaceId)}
        aria-label="Browser running in background — view"
        title="View background browser"
        className="inline-flex size-6 shrink-0 items-center justify-center rounded-md text-status-remote transition-colors duration-150 hover:bg-status-remote/15 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-status-remote/50"
      >
        <Globe className="size-3.5" aria-hidden />
      </button>
    );
  }

  return (
    <button
      type="button"
      onClick={() => openPeek(workspaceId)}
      aria-label="Browser running in background — view"
      className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-1.5 text-label font-semibold text-status-remote transition-colors duration-150 hover:bg-sel"
    >
      <Globe className="size-3.5" aria-hidden />
      Browser
    </button>
  );
}

export function TerminalBackgroundBrowserIndicator({
  active,
}: {
  active: boolean;
}) {
  const guiChrome = useGuiChrome();
  const workspaceId = useActiveWorkspaceId();
  const session = useBackgroundBrowserSession(workspaceId);

  if (!active || !guiChrome || !workspaceId || !session) return null;

  return (
    <BackgroundBrowserIndicator
      workspaceId={workspaceId}
      variant="pane-header"
    />
  );
}
