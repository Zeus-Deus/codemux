import { useState, useEffect, useMemo } from "react";
import { Wand2, X } from "lucide-react";
import { Button } from "@/components/ui/button";
import { selectActiveWorkspaceId, useAppStore, useHomeDir } from "@/stores/app-store";
import { basename } from "@/lib/path";
import { useUIStore } from "@/stores/ui-store";
import { useSidebar } from "@/components/ui/sidebar";
import {
  dbGetUiState,
  dbSetUiState,
  getProjectScripts,
} from "@/tauri/commands";

export function SidebarSetupBanner() {
  const { state } = useSidebar();
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const activeWorkspaceId = useAppStore((s) => selectActiveWorkspaceId(s));
  const homeDir = useHomeDir();
  const setShowSettings = useUIStore((s) => s.setShowSettings);

  const [dismissed, setDismissed] = useState(true);
  const [hasScripts, setHasScripts] = useState(true);

  const activeWorkspace = useMemo(() => {
    if (!workspaces) return null;
    return workspaces.find((w) => w.workspace_id === activeWorkspaceId);
  }, [workspaces, activeWorkspaceId]);

  const rawProjectRoot = activeWorkspace?.project_root ?? null;
  const projectRoot =
    rawProjectRoot !== null && homeDir !== null && rawProjectRoot === homeDir
      ? null
      : rawProjectRoot;
  const projectName = projectRoot ? basename(projectRoot) || "project" : null;

  const hasProjectWorkspaces = useMemo(() => {
    if (!workspaces || !projectRoot) return false;
    return workspaces.some(
      (w) => w.project_root === projectRoot || w.cwd === projectRoot,
    );
  }, [workspaces, projectRoot]);

  useEffect(() => {
    if (!projectRoot) return;

    dbGetUiState(`setup-banner-dismissed:${projectRoot}`)
      .then((val) => setDismissed(val === "true"))
      .catch(() => setDismissed(false));

    getProjectScripts(projectRoot)
      .then((saved) => {
        setHasScripts(
          Boolean(saved && (saved.setup.length > 0 || saved.teardown.length > 0)),
        );
      })
      .catch(() => setHasScripts(true));
  }, [projectRoot]);

  if (
    state === "collapsed" ||
    !projectRoot ||
    dismissed ||
    hasScripts ||
    !hasProjectWorkspaces
  ) {
    return null;
  }

  const handleDismiss = () => {
    setDismissed(true);
    dbSetUiState(`setup-banner-dismissed:${projectRoot}`, "true").catch(
      console.error,
    );
  };

  const handleConfigure = () => {
    setShowSettings(true, "projects");
  };

  return (
    <div className="shrink-0 px-2 py-1">
      <div className="group/setup flex h-8 items-center rounded-control transition-colors duration-150 hover:bg-sel">
        <button
          type="button"
          onClick={handleConfigure}
          title="Automate workspace setup with setup scripts and .codemuxinclude"
          className="flex h-full min-w-0 flex-1 items-center gap-2 rounded-control pl-2 text-left text-label text-muted-foreground transition-colors duration-150 group-hover/setup:text-foreground"
        >
          <Wand2 aria-hidden className="size-3.5 shrink-0" />
          <span className="truncate">Add setup scripts for {projectName}</span>
        </button>
        <Button
          variant="ghost"
          size="icon-xs"
          className="mr-1 shrink-0 text-subtle-foreground hover:text-foreground"
          onClick={handleDismiss}
          aria-label="Dismiss setup tip"
        >
          <X className="size-3" />
        </Button>
      </div>
    </div>
  );
}
