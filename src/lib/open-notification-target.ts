import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { toast } from "@/lib/toast";
import { useUIStore } from "@/stores/ui-store";
import { useAppStore } from "@/stores/app-store";
import { useEditorStore } from "@/stores/editor-store";
import { hasUnsavedReviewDrafts } from "@/components/workspace/review/pr-drafts";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { activatePane } from "@/tauri/commands";

/** A push can bypass the ordinary Back/Cancel path of a form. In-memory
 * edits survive a same-desktop navigation, even in a hidden tool. */
export function canFollowNotification({ switchDesktop = false } = {}): boolean {
  if (!document.documentElement.dataset.mobile) return true;
  const pending = document.querySelector("[data-mobile-unsaved]") ||
    (switchDesktop && (hasUnsavedReviewDrafts() ||
      Object.values(useEditorStore.getState().tabs).some((tab) => tab.isDirty || tab.pendingSave)));
  if (!pending) return true;
  return window.confirm(switchDesktop
    ? "Switch desktops and discard unsaved edits? This will reload Codemux."
    : "Discard your unsaved edits and open the agent?");
}

/** Where an agent notification leads. Snake_case to match the backend
 *  payloads in `src-tauri/src/notifications.rs`. */
export interface NotificationTargetIds {
  workspace_id: string;
  pane_id: string;
}

/**
 * Open the workspace and pane an agent notification is about, the same way a
 * sidebar click would. Shared by the native notification click (desktop), the
 * toast / Web Notification on a remote client, and web-push deep links.
 * Failures are reported as toasts; resolves to whether the agent was opened.
 */
export async function openNotificationTarget({
  workspace_id,
  pane_id,
}: NotificationTargetIds): Promise<boolean> {
  const exists = useAppStore
    .getState()
    .appState?.workspaces.some((w) => w.workspace_id === workspace_id);
  if (!exists) {
    toast.info("This workspace is no longer open.");
    return false;
  }
  if (!canFollowNotification()) return false;
  try {
    await activateWorkspaceInteraction(workspace_id);
    if (pane_id) await activatePane(pane_id);
    // A phone shows one destination at a time. Reveal the agent even
    // when Settings or a previously opened tool was covering the chat.
    if (document.documentElement.dataset.mobile) {
      const ui = useUIStore.getState();
      ui.closeUtilityPages();
      if (ui.showSettings) ui.setShowSettings(false);
      if (ui.showCommandPalette) ui.setShowCommandPalette(false);
      if (ui.showFileSearch) ui.setShowFileSearch(false);
      if (ui.showContentSearch) ui.setShowContentSearch(false);
      if (ui.addProjectSheet) ui.setAddProjectSheet(null);
      if (ui.rightPanelTabs[workspace_id]) ui.setRightPanelTab(workspace_id, null);
    }
    useMobileNavigationStore.getState().setHome(false);
    return true;
  } catch (error) {
    toast.error("Could not open the agent", { description: String(error) });
    return false;
  }
}
