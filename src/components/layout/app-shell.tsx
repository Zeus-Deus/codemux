import { useMobileBack } from "@/components/mobile/mobile-back";
import { useNotificationLink } from "@/hooks/use-notification-link";
import { useRemotePairingRequests } from "@/hooks/use-remote-pairing-requests";
import { useMobileLayout, useMobileViewport } from "@/hooks/use-mobile-layout";
import { lazy, useState, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useUIStore } from "@/stores/ui-store";
import { selectUtilityPage, type UtilityPage } from "@/lib/utility-pages";
import {
  useSettingsStore,
  selectDensity,
} from "@/stores/settings-store";
import {
  useSyncedSettingsStore,
} from "@/stores/synced-settings-store";
import { applyTheme } from "@/lib/themes";
import { useAppTheme, setThemeSource } from "@/hooks/use-app-theme";
import { useOmarchyStore } from "@/stores/omarchy-store";
import { applyTypography, resolveTypographySettings } from "@/lib/typography";
import { SidebarProvider, SidebarInset, useSidebar } from "@/components/ui/sidebar";
import { useBrowserPeekStore } from "@/stores/browser-peek-store";
import { AppSidebar } from "./app-sidebar";
import { TitleBar } from "./title-bar";
import { WorkspaceMain } from "./workspace-main";
import { EmptyState } from "./empty-state";
import { BootSplash } from "./boot-splash";
import { cn } from "@/lib/utils";
import { NeedsYouAnnouncer } from "./needs-you-announcer";
import { AppBackdrop } from "./app-backdrop";
import { useWorktreeIncludeToast } from "@/hooks/use-worktree-include-toast";
import { useMountedOnceOpen } from "@/hooks/use-mounted-once-open";
import { LazyBoundary } from "@/components/ui/lazy-boundary";
import { UtilityPageStandaloneContext } from "./utility-page";
import { PluginPage } from "@/contrib/react/plugin-page";
import { PlatformPluginPage } from "@/components/plugins/PlatformPluginViews";
import { parsePlatformPageId } from "@/components/plugins/plugin-actions";
import { markStartup } from "@/lib/perf/interaction-trace";
import { scheduleSequentialIdlePrefetch } from "@/lib/idle-prefetch";
import { trackRemoteNeedsYou } from "@/lib/needs-you";

import { isRemoteClient } from "@/components/remote/is-remote-client";

const LocalSessionImport = lazy(() => import("@/components/chat/LocalSessionImport").then(m => ({ default: m.LocalSessionImport })));
const MobileShell = lazy(() => import("@/components/mobile/mobile-shell").then(m => ({ default: m.MobileShell })));

const UTILITY_PAGE_ENTER = "animate-in fade-in-0 duration-150 ease-drawer";

const loadSettingsView = () => import("@/components/settings/settings-view");
const loadCommandPalette = () => import("@/components/overlays/command-palette");
const loadFileSearchDialog = () => import("@/components/search/file-search-dialog");
const loadContentSearchDialog = () => import("@/components/search/content-search-dialog");

const SettingsView = lazy(() =>
  loadSettingsView().then((module) => ({ default: module.SettingsView })),
);
const AutomationsView = lazy(() =>
  import("@/components/automations/automations-view").then((module) => ({ default: module.AutomationsView })),
);
const DevicesView = lazy(() =>
  import("@/components/devices/devices-view").then((module) => ({
    default: module.DevicesView,
  })),
);
const PullRequestsView = lazy(() =>
  import("@/components/pull-requests/pull-requests-view").then((module) => ({
    default: module.PullRequestsView,
  })),
);
const UsageView = lazy(() =>
  import("@/components/settings/usage-view").then((module) => ({
    default: module.UsageView,
  })),
);
const CommandPalette = lazy(() =>
  loadCommandPalette().then((module) => ({ default: module.CommandPalette })),
);
const AddProjectSheet = lazy(() =>
  import("@/components/overlays/add-project-sheet").then((module) => ({ default: module.AddProjectSheet })),
);
const FileSearchDialog = lazy(() =>
  loadFileSearchDialog().then((module) => ({ default: module.FileSearchDialog })),
);
const ContentSearchDialog = lazy(() =>
  loadContentSearchDialog().then((module) => ({ default: module.ContentSearchDialog })),
);
const BrowserPeekOverlay = lazy(() =>
  import("@/components/browser/BrowserPeekOverlay").then((module) => ({ default: module.BrowserPeekOverlay })),
);

export function AppShell(props: { onFirstPaint?: () => void } = {}) {
  useEffect(trackRemoteNeedsYou, []);
  const showImport = useUIStore((s) => s.showLocalSessionImport);
  const mobile = useMobileLayout();
  const addProjectOpen = useUIStore((s) => s.addProjectSheet !== null);
  const addProjectMounted = useMountedOnceOpen(addProjectOpen);
  return <>
    {showImport && !mobile && !isRemoteClient() && <LazyBoundary label="recent chat import" presentation="overlay"><LocalSessionImport /></LazyBoundary>}
    {addProjectMounted && <LazyBoundary label="Add project" className="fixed inset-0 z-50 h-screen" presentation="overlay" open={addProjectOpen}><AddProjectSheet /></LazyBoundary>}
    <AppShellContent {...props} />
  </>;
}

function AppShellContent({ onFirstPaint }: { onFirstPaint?: () => void } = {}) {
  const mobile = useMobileLayout();
  useMobileViewport();
  useMobileBack(mobile);
  useNotificationLink();
  useRemotePairingRequests();
  const isLoading = useAppStore((s) => s.appState === null);
  const settingsLoaded = useSettingsStore((s) => s.loaded);
  const syncedLoading = useSyncedSettingsStore((s) => s.isLoading);
  const hasWorkspaces = useAppStore(
    (s) => (s.appState?.workspaces.length ?? 0) > 0,
  );
  const lazyEnabled = useFeatureFlags((s) => s.enableLazyWorkspaceCreation);
  const activeDraftId = useChatDraftStore((s) => s.activeDraftId);
  const hasActiveDraft = activeDraftId !== null;
  const agentChatEnabled = useFeatureFlags((s) => s.enableAgentChat);
  const flagsLoaded = useFeatureFlags((s) => s.loaded);
  const [bootFadeDone, setBootFadeDone] = useState(false);
  const showSettings = useUIStore((s) => s.showSettings);
  const utilityPage = useUIStore(selectUtilityPage);
  const commandPaletteOpen = useUIStore((s) => s.showCommandPalette);
  const fileSearchOpen = useUIStore((s) => s.showFileSearch);
  const contentSearchOpen = useUIStore((s) => s.showContentSearch);
  const commandPaletteMounted = useMountedOnceOpen(commandPaletteOpen);
  const fileSearchMounted = useMountedOnceOpen(fileSearchOpen);
  const contentSearchMounted = useMountedOnceOpen(contentSearchOpen);
  const activeWorkspaceId = useActiveWorkspaceId();
  const browserPeekOpen = useBrowserPeekStore((s) => s.openWorkspaceId !== null || s.pluginPeek !== null);
  useEffect(() => {
    const state = useBrowserPeekStore.getState();
    if ((state.openWorkspaceId !== null && state.openWorkspaceId !== activeWorkspaceId) ||
      (state.pluginPeek !== null && state.pluginPeek.workspaceId !== activeWorkspaceId)) state.closeAll();
  }, [activeWorkspaceId]);
  const [browserPeekMounted, setBrowserPeekMounted] = useState(false);
  useEffect(() => {
    if (browserPeekOpen) setBrowserPeekMounted(true);
  }, [browserPeekOpen]);
  const setCommandPaletteOpen = useUIStore((s) => s.setShowCommandPalette);
  const sidebarOpen = useUIStore((s) => s.sidebarOpen);
  const setSidebarOpen = useUIStore((s) => s.setSidebarOpen);
  const sidebarWidth = useUIStore((s) => s.sidebarWidth);
  const setSidebarWidth = useUIStore((s) => s.setSidebarWidth);

  const syncedThemeId = useSyncedSettingsStore((s) => s.settings?.appearance?.theme ?? "default");

  const typographyAppearance = useSyncedSettingsStore((s) => s.settings?.appearance);
  const updateSyncedSetting = useSyncedSettingsStore((s) => s.updateSetting);
  const legacyPalette = useSettingsStore((s) => s.settings["appearance.palette"]);
  const density = useSettingsStore(selectDensity);
  const { theme: activeTheme, discovered, source, savedSource } = useAppTheme();
  const appearanceReady = settingsLoaded && !syncedLoading && discovered;
  const typography = useMemo(
    () => resolveTypographySettings(typographyAppearance),
    [typographyAppearance],
  );

  useEffect(() => {
    useSettingsStore.getState().load();
    void useOmarchyStore.getState().load();
  }, []);

  useEffect(() => {
    if (appearanceReady && !savedSource) setThemeSource(source);
  }, [appearanceReady, savedSource, source]);

  useLayoutEffect(() => {
    const root = document.documentElement;
    if (appearanceReady) {
      if (!commandPaletteOpen) applyTheme(activeTheme);
      applyTypography(root, typography);
    }
    delete root.dataset.pal;
    root.dataset.density = density;
  }, [activeTheme, density, appearanceReady, typography, commandPaletteOpen]);

  useEffect(() => {
    if (!appearanceReady) return;
    if (legacyPalette !== "warm") return;
    if (syncedThemeId !== "system" && syncedThemeId !== "dark" && syncedThemeId !== "default") return;
    updateSyncedSetting("appearance", "theme", "warm")
      .then(() => {
        useSettingsStore.getState().set("appearance.palette", "cool");
      })
      .catch(console.error);
  }, [appearanceReady, legacyPalette, syncedThemeId, updateSyncedSetting]);

  useWorktreeIncludeToast();

  useEffect(
    () =>
      useAppStore.subscribe((state, prev) => {
        if (
          state.pendingActivationAt !== null &&
          state.pendingActivationAt !== prev.pendingActivationAt
        ) {
          useUIStore.getState().closeUtilityPages();
        }
      }),
    [],
  );
  const lastDraftId = useRef(activeDraftId);
  useEffect(() => {
    if (activeDraftId !== null && activeDraftId !== lastDraftId.current) {
      useUIStore.getState().closeUtilityPages();
    }
    lastDraftId.current = activeDraftId;
  }, [activeDraftId]);

  useEffect(() => {
    if (isLoading || !settingsLoaded || syncedLoading) return;
    markStartup("shell-ready");
    const raf =
      typeof requestAnimationFrame === "function"
        ? requestAnimationFrame
        : (callback: FrameRequestCallback) =>
            setTimeout(() => callback(performance.now()), 0) as unknown as number;
    const cancelRaf =
      typeof cancelAnimationFrame === "function"
        ? cancelAnimationFrame
        : (handle: number) => clearTimeout(handle);
    let secondFrame = 0;
    let cancelled = false;
    let cancelPrefetch = () => {};
    const firstFrame = raf(() => {
      secondFrame = raf(() => {
        if (cancelled) return;
        markStartup("shell-first-paint");
        onFirstPaint?.();
        cancelPrefetch = scheduleSequentialIdlePrefetch([
          loadCommandPalette,
          () => import("@/components/chat/AgentChatPane"),
          () => import("@/components/terminal/TerminalPane"),
          loadFileSearchDialog,
          loadContentSearchDialog,
          loadSettingsView,
        ]);
      });
    });
    return () => {
      cancelled = true;
      cancelRaf(firstFrame);
      cancelRaf(secondFrame);
      cancelPrefetch();
    };
  }, [isLoading, settingsLoaded, syncedLoading, onFirstPaint]);

  useEffect(() => {
    useUIStore.getState().setSidebarToggleFn(() => {
      const ui = useUIStore.getState();
      ui.setSidebarOpen(!ui.sidebarOpen);
    });
    return () => useUIStore.getState().setSidebarToggleFn(null);
  }, []);

  if (isLoading || !settingsLoaded || syncedLoading) return <BootSplash />;

  if (showSettings) {
    return (
      <>
        <AppBackdrop />
        <LazyBoundary label="Settings" className="h-screen">
          <SettingsView />
        </LazyBoundary>
      </>
    );
  }

  const shellAvailable = hasWorkspaces || (lazyEnabled && hasActiveDraft);
  if (utilityPage && (mobile || !shellAvailable)) {
    return (
      <UtilityPageStandaloneContext.Provider value={true}>
        <AppBackdrop />
        <div className={cn("h-screen", UTILITY_PAGE_ENTER)}>
          <LazyBoundary label={utilityPageLabel(utilityPage)} className="h-full">
            <UtilityPageContent page={utilityPage} />
          </LazyBoundary>
        </div>
      </UtilityPageStandaloneContext.Provider>
    );
  }

  if (mobile) return <LazyBoundary label="mobile workspace" className="h-screen"><MobileShell overlays={<>
    {commandPaletteMounted && <LazyBoundary label="commands" presentation="overlay" open={commandPaletteOpen}><CommandPalette open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen}/></LazyBoundary>}
    {fileSearchMounted && <LazyBoundary label="file search" presentation="overlay" open={fileSearchOpen}><FileSearchDialog/></LazyBoundary>}
    {contentSearchMounted && <LazyBoundary label="search" presentation="overlay" open={contentSearchOpen}><ContentSearchDialog/></LazyBoundary>}
  </>} /></LazyBoundary>;

  // Full-screen empty state — no sidebar, no title bar. Bypassed when
  // a lazy-creation draft is active, so the draft surface can render
  // inside the normal app shell (sidebar, title bar, WorkspaceMain).
  if (!hasWorkspaces && !(lazyEnabled && hasActiveDraft)) {
    if (!flagsLoaded || (lazyEnabled && agentChatEnabled)) return <BootSplash />;
    return <EmptyState />;
  }

  return (
    <div
      className={cn(
        "relative flex h-screen max-h-screen flex-col overflow-hidden",
        !bootFadeDone && "motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-250",
      )}
      onAnimationEnd={(e) => {
        if (e.target === e.currentTarget) setBootFadeDone(true);
      }}
    >
      <TitleBar
        sidebarOpen={sidebarOpen}
        onToggleSidebar={() => setSidebarOpen(!sidebarOpen)}
      />
      <NeedsYouAnnouncer />
      <AppBackdrop />
      <SidebarProvider
        open={sidebarOpen}
        onOpenChange={setSidebarOpen}
        width={sidebarWidth}
        onWidthChange={setSidebarWidth}
        className="flex-1 min-h-0"
      >
        <SidebarToggleBridge />
        <AppSidebar />
        <SidebarInset className="flex flex-col overflow-hidden h-full min-w-0">
          <div
            className="flex min-h-0 min-w-0 flex-1 flex-col"
            inert={utilityPage !== null}
          >
            <WorkspaceMain />
          </div>
          {utilityPage && (
            <div
              data-utility-page=""
              className={cn(
                "absolute inset-0 z-20 flex flex-col bg-background",
                UTILITY_PAGE_ENTER,
              )}
            >
              <LazyBoundary label={utilityPageLabel(utilityPage)} className="h-full">
                <UtilityPageContent page={utilityPage} />
              </LazyBoundary>
            </div>
          )}
          {/* Shared browser/plugin peek — absolutely positioned
              inside this `relative` SidebarInset, so it floats over
              WorkspaceMain without resizing it. Browser views retain their
              GUI-chrome gate; plugin views open through host.peek. */}
          {(browserPeekOpen || browserPeekMounted) && !utilityPage && (
            <LazyBoundary
              label="browser peek"
              className="absolute bottom-3.5 right-3.5 z-30 h-75 w-110 rounded-lg bg-popover shadow-float"
            >
              <BrowserPeekOverlay />
            </LazyBoundary>
          )}
        </SidebarInset>
        {commandPaletteMounted && (
          <LazyBoundary
            label="command palette"
            className="fixed inset-0 z-50 h-screen"
            presentation="overlay"
            open={commandPaletteOpen}
          >
            <CommandPalette
              open={commandPaletteOpen}
              onOpenChange={setCommandPaletteOpen}
            />
          </LazyBoundary>
        )}
        {fileSearchMounted && (
          <LazyBoundary
            label="file search"
            className="fixed inset-0 z-50 h-screen"
            presentation="overlay"
            open={fileSearchOpen}
          >
            <FileSearchDialog />
          </LazyBoundary>
        )}
        {contentSearchMounted && (
          <LazyBoundary
            label="content search"
            className="fixed inset-0 z-50 h-screen"
            presentation="overlay"
            open={contentSearchOpen}
          >
            <ContentSearchDialog />
          </LazyBoundary>
        )}
      </SidebarProvider>
    </div>
  );
}

const UTILITY_PAGE_LABELS: Record<string, string> = {
  automations: "Automations",
  devices: "Devices",
  "pull-requests": "Pull requests",
  usage: "Usage",
};

function utilityPageLabel(page: UtilityPage): string {
  return UTILITY_PAGE_LABELS[page] ?? "plugin page";
}

function UtilityPageContent({ page }: { page: UtilityPage }) {
  if (page.startsWith("plugin:")) {
    const id = page.slice("plugin:".length);
    const platform = parsePlatformPageId(id);
    if (platform) return <PlatformPluginPage {...platform} />;
    return <PluginPage id={id} />;
  }
  if (page === "automations") return <AutomationsView />;
  if (page === "devices") return <DevicesView />;
  if (page === "usage") return <UsageView />;
  return <PullRequestsView />;
}

function SidebarToggleBridge() {
  const { toggleSidebar } = useSidebar();
  useEffect(() => {
    useUIStore.getState().setSidebarToggleFn(toggleSidebar);
  }, [toggleSidebar]);
  return null;
}
