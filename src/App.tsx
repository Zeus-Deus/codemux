import { Slot } from "@/contrib/react/slot";
import { APP_OVERLAY_AREA } from "@/sdk/areas";
import { useChatGptStore } from "@/stores/chatgpt-store";
import { useChatGptStatus } from "@/hooks/use-chatgpt-status";
import { ChatGptWelcome } from "@/components/auth/chatgpt-welcome";
import { lazy, useCallback, useEffect, useRef } from "react";
import { useAppStateInit } from "@/hooks/use-app-state";
import { useKeyboardShortcuts } from "@/hooks/use-keyboard-shortcuts";
import { useWorkspaceStatusTracking } from "@/hooks/use-workspace-status-tracking";
import { useAsyncQuestionAttention } from "@/hooks/use-async-question-attention";
import { useAuthEvents } from "@/hooks/use-auth-events";
import { useTunnelStatusEvents } from "@/hooks/use-tunnel-status-events";
import { useSkillsSync } from "@/hooks/use-skills-sync";
import { useScrollbackSerializer } from "@/hooks/use-scrollback-serializer";
import { useTerminalCacheGc } from "@/hooks/use-terminal-cache-gc";
import { useTerminalThemeSync } from "@/hooks/use-terminal-theme-sync";
import { useTerminalCwdPoll } from "@/hooks/use-terminal-cwd-poll";
import { useAutomationFireToast } from "@/hooks/use-automation-fire-toast";
import { useWorktreeCleanupToast } from "@/components/worktree-cleanup/use-worktree-cleanup-toast";
import { useWorktreeCleanupStore } from "@/components/worktree-cleanup/worktree-cleanup-store";
import { useWebNotifications } from "@/hooks/use-web-notifications";
import { useNotificationActivate } from "@/hooks/use-notification-activate";
import { useEnvironmentRuntime } from "@/environments/use-environment-runtime";
import { useSmoothScrollingInit } from "@/hooks/use-smooth-scrolling";
import { useRendererModeInit } from "@/hooks/use-renderer-mode";
import { AppShell } from "@/components/layout/app-shell";
import { ContribBoundary } from "@/contrib/react/boundary";
import { PlatformPluginContributions } from "@/components/plugins/PlatformPluginContributions";
import { RemoteConnectionBanner } from "@/components/remote/remote-connection-indicator";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { Toaster } from "@/components/ui/sonner";
import { PrEventWatcher } from "@/components/pull-requests/pr-event-watcher";
import { InterfaceSizeHud } from "@/components/overlays/interface-size-hud";
import { UpdateToast } from "@/components/update/update-toast";
import { LoginScreen } from "@/components/auth/login-screen";
import { useAppStore } from "@/stores/app-store";
import { useAuthStore } from "@/stores/auth-store";
import { useFeatureFlagsInit } from "@/stores/feature-flags";
import { useEnsureDraftWhenEmpty } from "@/hooks/use-ensure-draft-when-empty";
import { useReseedBootstrapDrafts } from "@/stores/chat-draft-store";
import { useTranscriptSelectionHighlight } from "@/hooks/use-transcript-selection-highlight";
import { getHomeDir } from "@/tauri/commands";
import { useUIStore } from "@/stores/ui-store";
import { useRemotePathPickerStore } from "@/components/remote/remote-path-picker-store";
import { LazyBoundary } from "@/components/ui/lazy-boundary";
import { useCloseGuardStore } from "@/lib/close-guard";
import { useActiveWorkspacePersistenceErrors } from "@/hooks/use-active-workspace-persistence-errors";
import { useAgentChatWarnings } from "@/hooks/use-agent-chat-warnings";
import { markStartup } from "@/lib/perf/interaction-trace";
import { usePostPaintPendingSessionRefresh } from "@/hooks/use-post-paint-session-refresh";

const ThemeStudio = lazy(() =>
  import("@/components/settings/theme-studio").then((module) => ({
    default: module.ThemeStudio,
  })),
);
const RemotePathPicker = lazy(() =>
  import("@/components/remote/remote-path-picker").then((module) => ({
    default: module.RemotePathPicker,
  })),
);
const RenameWorkspaceDialog = lazy(() =>
  import("@/components/overlays/rename-workspace-dialog").then((module) => ({
    default: module.RenameWorkspaceDialog,
  })),
);
const ShortcutsSheet = lazy(() =>
  import("@/components/overlays/shortcuts-sheet").then((module) => ({
    default: module.ShortcutsSheet,
  })),
);

const WorktreeCleanupDialog = lazy(() =>
  import("@/components/worktree-cleanup/worktree-cleanup-dialog").then((module) => ({
    default: module.WorktreeCleanupDialog,
  })),
);

const CloseGuardDialog = lazy(() =>
  import("@/components/overlays/close-guard-dialog").then((module) => ({
    default: module.CloseGuardDialog,
  })),
);

function App() {
  useChatGptStatus();
  const localMode = useChatGptStore((s) => s.localMode);
  const localReady = useChatGptStore((s) => s.ready);
  const cloudLogin = useChatGptStore((s) => s.cloudLogin);
  const isAuthenticated = useAuthStore((s) => s.isAuthenticated);
  const isLoading = useAuthStore((s) => s.isLoading);
  const sessionStatus = useAuthStore((s) => s.sessionStatus);
  const renameWorkspaceId = useUIStore((s) => s.renameWorkspaceId);
  const themeStudioRequest = useUIStore((s) => s.themeStudio);
  const showShortcutsSheet = useUIStore((s) => s.showShortcutsSheet);
  const remotePathRequest = useRemotePathPickerStore((s) => s.request);
  const closeGuardPrompt = useCloseGuardStore((s) => s.prompt);
  const worktreeCleanupOpen = useWorktreeCleanupStore((s) => s.open);
  const postPaintStartupBegan = useRef(false);

  useEffect(() => {
    if (isAuthenticated && cloudLogin) useChatGptStore.setState({ cloudLogin: false });
  }, [isAuthenticated, cloudLogin]);

  useEffect(() => {
    markStartup("local-session-start");
    void useAuthStore
      .getState()
      .bootstrapSession()
      .finally(() => markStartup("local-session-ready"));
  }, []);

  const handleShellFirstPaint = useCallback(() => {
    const firstRun = !postPaintStartupBegan.current;
    if (firstRun) {
      postPaintStartupBegan.current = true;
      markStartup("remote-session-start");
    }
    if (useAuthStore.getState().sessionStatus === "signed-out") return;
    const refreshed = useAuthStore.getState().refreshSession();
    void (firstRun
      ? refreshed.finally(() => markStartup("remote-session-ready"))
      : refreshed);
  }, []);

  usePostPaintPendingSessionRefresh(
    isLoading,
    sessionStatus,
    handleShellFirstPaint,
  );

  useAuthEvents();
  useAsyncQuestionAttention();

  useTunnelStatusEvents();

  useSkillsSync();

  useEffect(() => {
    void (async () => {
      try {
        const homeDir = await getHomeDir();
        useAppStore.getState().setHomeDir(homeDir);
      } catch (err) {
        console.error("Failed to cache home dir:", err);
      }
    })();
  }, []);

  useAppStateInit(!(isAuthenticated || localMode));
  useKeyboardShortcuts();
  useWorkspaceStatusTracking();
  useScrollbackSerializer();
  useFeatureFlagsInit();
  useEnsureDraftWhenEmpty();
  useReseedBootstrapDrafts();
  useTerminalCacheGc();
  useTerminalThemeSync();
  useTerminalCwdPoll();
  useAutomationFireToast();
  useWorktreeCleanupToast();
  useActiveWorkspacePersistenceErrors();
  useAgentChatWarnings();
  useSmoothScrollingInit();
  useRendererModeInit();
  // WebKitGTK otherwise paints the virtualized boxes between selected chat
  // messages. Keep native selection semantics and paint exact text ranges.
  useTranscriptSelectionHighlight();
  useWebNotifications();
  useNotificationActivate();
  useEnvironmentRuntime(isAuthenticated);

  if (isLoading || (!isAuthenticated && (!localReady || !localMode || cloudLogin))) {
    return <><LoginScreen /><ChatGptWelcome enterWorkbench /></>;
  }

  return (
    <>
      <AppShell onFirstPaint={handleShellFirstPaint} />
      <ChatGptWelcome enterWorkbench={false} />
      {renameWorkspaceId && (
        <LazyBoundary
          label="workspace rename"
          className="fixed inset-0 z-50 h-screen"
          presentation="overlay"
        >
          <RenameWorkspaceDialog />
        </LazyBoundary>
      )}
      {showShortcutsSheet && (
        <LazyBoundary
          label="keyboard shortcuts"
          className="fixed inset-0 z-50 h-screen"
          presentation="overlay"
        >
          <ShortcutsSheet />
        </LazyBoundary>
      )}
      {themeStudioRequest && (
        <LazyBoundary
          label="Theme Studio"
          className="fixed inset-0 z-50 h-screen"
          presentation="overlay"
        >
          <ThemeStudio />
        </LazyBoundary>
      )}
      {closeGuardPrompt && (
        <LazyBoundary
          label="close confirmation"
          className="fixed inset-0 z-50 h-screen"
          presentation="overlay"
        >
          <CloseGuardDialog />
        </LazyBoundary>
      )}
      {worktreeCleanupOpen && (
        <LazyBoundary
          label="worktree cleanup"
          className="fixed inset-0 z-50 h-screen"
          presentation="overlay"
        >
          <WorktreeCleanupDialog />
        </LazyBoundary>
      )}
      <UpdateToast />
      {isRemoteClient() && remotePathRequest && (
        <LazyBoundary
          label="remote path picker"
          className="fixed inset-0 z-50 h-screen"
          presentation="overlay"
        >
          <RemotePathPicker />
        </LazyBoundary>
      )}
      {isRemoteClient() && <RemoteConnectionBanner />}
      <PrEventWatcher />
      <InterfaceSizeHud />
      <ContribBoundary id="platform-plugins" variant="silent">
        <PlatformPluginContributions />
      </ContribBoundary>
      <Slot area={APP_OVERLAY_AREA} variant="silent" />
      <Toaster />
    </>
  );
}

export default App;
