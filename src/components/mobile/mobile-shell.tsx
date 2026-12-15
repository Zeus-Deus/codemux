import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { parentTool } from "./mobile-back";
import { MobileWorkspaceList } from "./mobile-workspace-list";
import { MobileKeyboardDismiss } from "./mobile-keyboard-dismiss";
import { MobileWorkspaceActions } from "./mobile-workspace-actions";
import { BrowserPeekOverlay } from "@/components/browser/BrowserPeekOverlay";
import { useBrowserPeekStore } from "@/stores/browser-peek-store";
import { useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeft,
  Bell,
  Check,
  CalendarClock,
  ChartColumn,
  ChevronDown,
  ChevronRight,
  MessageSquare,
  Globe,
  ListTodo,
  History,
  Users,
  Folder,
  FolderPlus,
  FileSearch,
  GitBranch,
  GitFork,
  GitPullRequest,
  MonitorSmartphone,
  MoreHorizontal,
  Plus,
  Search,
  Settings,
} from "lucide-react";
import { useActiveWorkspace } from "@/stores/app-store";
import { useUIStore, type RightPanelTab } from "@/stores/ui-store";
import { InboxLifecycle } from "@/components/layout/use-inbox-lifecycle";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { cn } from "@/lib/utils";
import type { WorkspaceSnapshot } from "@/tauri/types";
import { WorkspaceMain } from "@/components/layout/workspace-main";
import { RemoteConnectionBanner } from "@/components/remote/remote-connection-indicator";
import { toast } from "@/lib/toast";
import { MobileHistorySheet } from "./mobile-history-sheet";
import { MobileInstall } from "./mobile-install";
import { MobileSessionSheet } from "./mobile-session-sheet";
import { WorkspaceStatusCluster } from "@/components/chat/WorkspaceStatusCluster";
import { MobilePickerContent, MobileSheetContent } from "./mobile-sheet";
import {
  Sheet,
  SheetHeader,
  SheetTitle,
  SheetDescription,
} from "@/components/ui/sheet";

export function MobileShell({ overlays }: { overlays: ReactNode }) {
  const workspace = useActiveWorkspace();
  const newWorkspaceOpen = useUIStore((s) => s.showNewWorkspaceDialog);
  const newWorkspaceProjectDir = useUIStore((s) => s.newWorkspaceProjectDir);
  const peek = useBrowserPeekStore((s) => !!(s.openWorkspaceId || s.pluginPeek));
  const draft = useChatDraftStore((s) => s.activeDraftId);
  const home = useMobileNavigationStore((s) => s.home);
  const [openedWorkspace, setOpenedWorkspace] = useState(!home || !!draft);
  useEffect(() => {
    if (!home || draft) setOpenedWorkspace(true);
  }, [home, draft]);
  const setHome = useMobileNavigationStore((s) => s.setHome);
  const sheet = useMobileNavigationStore((s) => s.sheet);
  const setSheet = useMobileNavigationStore((s) => s.setSheet);
  useEffect(() => {
    if (peek) setSheet(null);
  }, [peek, setSheet]);
  const toolsButton = useRef<HTMLButtonElement>(null);
  const sessionButton = useRef<HTMLButtonElement>(null);
  const panel = useUIStore((s) =>
    workspace ? s.rightPanelTabs[workspace.workspace_id] : null,
  );
  const parent = parentTool(panel);
  const ui = useUIStore.getState;
  const startChat = (projectDir?: string | null) => {
    const store = useChatDraftStore.getState();
    const next = projectDir
      ? store.getOrCreateProjectDraft(projectDir)
      : store.getOrCreateHomeDraft({ lockedToHome: true });
    store.setActiveDraft(next.draftId);
    setHome(false);
  };
  // Shared commands and project actions also enter the GUI flow on mobile.
  useEffect(() => {
    if (!newWorkspaceOpen) return;
    startChat(newWorkspaceProjectDir);
    ui().setShowNewWorkspaceDialog(false);
  }, [newWorkspaceOpen, newWorkspaceProjectDir]);
  const openWorkspace = useCallback(async (id: string) => {
    try {
      await activateWorkspaceInteraction(id);
    } catch (error) {
      toast.error("Could not open workspace", { description: String(error) });
    }
  }, []);
  const selectPanel = (tab: RightPanelTab | null) => {
    if (workspace) ui().setRightPanelTab(workspace.workspace_id, tab);
  };
  const appAction = (
    label: string,
    Icon: typeof Search,
    run: () => void,
  ) => (
    <button
      key={label}
      onClick={() => {
        setSheet(null);
        run();
      }}
    >
      <Icon size={18} aria-hidden />
      {label}
    </button>
  );
  const appActions = (
    <div className="mobile-actions">
      {appAction("All commands", Search, () => ui().setShowCommandPalette(true))}
      {workspace && !draft && !home && appAction("Search in files", FileSearch, () => ui().setShowContentSearch(true))}
      {appAction("New workspace", Plus, () => startChat())}
      {appAction("New project", FolderPlus, () => ui().setAddProjectSheet("new"))}
      {appAction("Clone repository", GitFork, () => ui().setAddProjectSheet("clone"))}
      {workspace && !draft && !home && (
        <MobileWorkspaceActions
          key={workspace.workspace_id}
          workspace={workspace}
          onDone={() => setSheet(null)}
        />
      )}
      {appAction("Settings", Settings, () => ui().setShowSettings(true))}
      {appAction("Automations", CalendarClock, () => ui().setShowAutomations(true))}
      {appAction("Devices", MonitorSmartphone, () => ui().setShowDevices(true))}
      {appAction("All pull requests", GitPullRequest, () => ui().setShowPullRequests(true))}
      {appAction("Usage", ChartColumn, () => ui().setShowUsage(true))}
      {appAction("Install and notifications", Bell, () => setSheet("install"))}
    </div>
  );
  return (
    <div className="mobile-shell">
      <InboxLifecycle />
      <header className={cn("mobile-header", home && "mobile-home-header")}>
        {!home && (
          <button
            aria-label={
              !panel || draft ? "All workspaces" : parent ? `Back to ${parent}` : "Back to conversation"
            }
            onClick={() =>
              panel && !draft ? selectPanel(parent) : setHome(true)
            }
          >
            <ArrowLeft size={20} />
          </button>
        )}
        {!home && workspace && !draft ? (
          <button
            ref={sessionButton}
            className="mobile-title"
            aria-label="Switch session"
            aria-haspopup="dialog"
            aria-expanded={sheet === "sessions"}
            onClick={() => setSheet("sessions")}
          >
            <span className="min-w-0">
              <span className="block truncate font-semibold">
                {workspace.title}
              </span>
              <span className="block truncate text-label text-muted-foreground">
                {sessionSubtitle(workspace)}
              </span>
            </span>
            <ChevronDown size={14} className="shrink-0 text-muted-foreground" />
          </button>
        ) : (
          // With no back button on the list, inset the title to the
          // content's 16px edge instead of the header's 8px.
          <div className={cn("min-w-0 flex-1 truncate font-semibold", home && "pl-2")}>
            {home ? "Workspaces" : "New workspace"}
          </div>
        )}
        {/* The list's title and its one primary action live in the app bar,
            so the first workspace row starts right under the search. */}
        {home && (
          <button aria-label="New workspace" onClick={() => startChat()}>
            <Plus size={20} />
          </button>
        )}
        {home && (
          <button
            aria-label="Install and notifications"
            onClick={() => setSheet("install")}
          >
            <Bell size={20} />
          </button>
        )}
        <MobileKeyboardDismiss />
        <button
          ref={toolsButton}
          className="mobile-tools-trigger"
          aria-label={home ? "Actions" : "Workspace tools"}
          aria-haspopup="dialog"
          aria-expanded={sheet === "tools"}
          onClick={() => setSheet("tools")}
        >
          <MoreHorizontal size={20} />
        </button>
      </header>
      <RemoteConnectionBanner inline />
      {home && (
        <MobileWorkspaceList
          onOpen={openWorkspace}
          onCreate={() => startChat()}
          onInstall={() => setSheet("install")}
        />
      )}
      {openedWorkspace && (
        <div
          className="mobile-content min-h-0 flex-1 flex flex-col"
          style={{ display: home ? "none" : "flex" }}
          inert={home || undefined}
        >
          <WorkspaceMain mobile />
        </div>
      )}
      {workspace && !draft && (
        <MobileSessionSheet
          workspace={workspace}
          open={sheet === "sessions"}
          onOpenChange={(open) => setSheet(open ? "sessions" : null)}
          returnFocusRef={sessionButton}
        />
      )}
      {sheet === "history" && workspace && !draft && (
        <MobileHistorySheet
          key={workspace.workspace_id}
          workspaceId={workspace.workspace_id}
          onClose={() => setSheet(null)}
          returnFocusRef={toolsButton}
        />
      )}
      <Sheet open={sheet === "tools"} onOpenChange={(open) => setSheet(open ? "tools" : null)}>
        <MobileSheetContent
          onDismiss={() => setSheet(null)}
          className="mobile-tools-sheet"
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            if (!document.querySelector('[role="dialog"][data-state="open"]')) {
              toolsButton.current?.focus({ preventScroll: true });
            }
          }}
        >
          <SheetHeader>
            <SheetTitle>
              {home || draft ? "Codemux" : "Workspace tools"}
            </SheetTitle>
            {workspace && !draft && !home && (
              <button
                className="mobile-all-tools"
                onClick={() => {
                  ui().openRightPanelPicker(workspace.workspace_id);
                  setSheet(null);
                }}
              >
                All tools
                <ChevronRight size={16} aria-hidden />
              </button>
            )}
            <SheetDescription className="truncate">
              {!home && !draft && workspace
                ? workspace.title
                : "Projects, preferences and your desktop."}
            </SheetDescription>
          </SheetHeader>
          <div className="mobile-sheet-body">
            {workspace && !draft && !home && (
              <>
                <div className="mobile-tool-grid">
                  <button
                    onClick={() => {
                      selectPanel(null);
                      setSheet("history");
                    }}
                  >
                    <History size={20} />
                    <span>History</span>
                  </button>
                  {[
                    { tab: "files" as const, label: "Files", icon: Folder },
                    {
                      tab: "changes" as const,
                      label: "Changes",
                      icon: GitBranch,
                    },
                    { tab: "review" as const, label: "Review", icon: Check },
                    { tab: "tasks" as const, label: "Tasks", icon: ListTodo },
                    {
                      tab: "subagents" as const,
                      label: "Subagents",
                      icon: Users,
                    },
                    { tab: "browser" as const, label: "Browser", icon: Globe },
                  ].map(({ tab, label, icon: Icon }) => (
                    <button
                      key={label}
                      aria-current={panel === tab ? "page" : undefined}
                      onClick={() => {
                        selectPanel(tab);
                        setSheet(null);
                      }}
                    >
                      <Icon size={20} />
                      <span>{label}</span>
                    </button>
                  ))}
                  <button
                    onClick={() => setSheet("sessions")}
                  >
                    <MessageSquare size={20} />
                    <span>Sessions</span>
                  </button>
                </div>
                <div className="mobile-workspace-context">
                  <span className="flex min-w-0 items-center gap-2 text-muted-foreground">
                    {workspace.git_branch && <GitBranch size={16} aria-hidden className="shrink-0" />}
                    <span className="truncate font-mono">{workspace.git_branch ?? workspace.cwd}</span>
                  </span>
                  <WorkspaceStatusCluster />
                </div>
              </>
            )}
            {workspace && !draft && !home ? (
              <details
                className="mobile-more-actions"
                onToggle={(e) => {
                  if (e.currentTarget.open) e.currentTarget.scrollIntoView({ block: "start" });
                }}
              >
                <summary>
                  Workspace and app actions
                  <ChevronDown size={18} aria-hidden />
                </summary>
                {appActions}
              </details>
            ) : (
              appActions
            )}
          </div>
        </MobileSheetContent>
      </Sheet>
      <Sheet open={sheet === "install"} onOpenChange={(open) => setSheet(open ? "install" : null)}>
        <MobilePickerContent title="Install and notifications" onDismiss={() => setSheet(null)}>
          <MobileInstall />
        </MobilePickerContent>
      </Sheet>
      {peek && <BrowserPeekOverlay />}
      {overlays}
    </div>
  );
}

/** The active session's name, unless it only repeats the workspace title (a
 *  terminal tab is named after its workspace) — then the branch says more. */
function sessionSubtitle(workspace: WorkspaceSnapshot) {
  const tab = workspace.tabs.find((t) => t.tab_id === workspace.active_tab_id);
  if (tab && tab.title !== workspace.title) return tab.title;
  return workspace.git_branch ?? tab?.title ?? "Sessions";
}
