import { LocalSessionImportEntry } from "@/components/chat/LocalSessionImportEntry";
import { FolderOpen, GitBranch, Plus } from "lucide-react";
import { Button } from "@/components/ui/button";
import { MenuKeycap } from "@/components/ui/menu-chrome";
import { WindowChrome } from "@/components/layout/window-chrome";
import { openDroppedFolder, useProjectActions } from "@/hooks/use-project-actions";
import { useFolderDrop } from "@/hooks/use-folder-drop";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { useUIStore } from "@/stores/ui-store";
import wordmark from "@/assets/codemux-wordmark.svg";
import {
  RecentProjectList,
  useRecentProjects,
} from "./recent-projects";
import { describeError } from "@/lib/describe-error";

const WORDMARK_MASK = {
  mask: `url("${wordmark}") center / contain no-repeat`,
  WebkitMask: `url("${wordmark}") center / contain no-repeat`,
};

export function EmptyState() {
  const { openProject, openAddProject } = useProjectActions();
  const recentProjects = useRecentProjects(true);
  const dragging = useFolderDrop((path) => {
    // The Add project sheet takes drops itself while it is open.
    if (useUIStore.getState().addProjectSheet) return;
    void openDroppedFolder(path);
  });

  const handleOpenProject = async () => {
    try {
      await openProject();
    } catch (err) {
      toast.error(`Couldn't open the project: ${describeError(err)}`);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex flex-col items-center overflow-y-auto bg-background">
      <WindowChrome />
      {/* `my-auto` centres while it fits and scrolls from the top when the
          window is too short, where flex centring would clip the top. */}
      <div className="my-auto flex w-full max-w-108 flex-col items-center px-4 py-12">
        {/* Wordmark */}
        {/* The asset has a fixed light fill; painting it through a mask in
            the theme's ink keeps it legible on light themes too. */}
        <div
          aria-hidden
          className="mb-10 aspect-[11/2] h-18 shrink-0 select-none bg-foreground opacity-80"
          style={WORDMARK_MASK}
        />

        {/* Open project card */}
        <button
          type="button"
          onClick={() => void handleOpenProject()}
          data-drop-target={dragging || undefined}
          className={cn(
            "flex w-full flex-col items-center gap-1 rounded-xl border border-dashed border-line-strong px-6 py-9 text-center transition-colors duration-150 hover:bg-sel",
            dragging && "border-muted-foreground bg-sel",
          )}
        >
          <FolderOpen className="mb-2 size-5 text-muted-foreground" />
          <span className="text-body font-semibold text-foreground">Open project</span>
          <span className="text-label text-muted-foreground">
            {dragging
              ? "Drop the folder to open it"
              : "Open a local folder with your code, or drop one here"}
          </span>
          <MenuKeycap actionId="openProject" className="mt-2 ml-0 inline-block" />
        </button>

        <RecentProjectList projects={recentProjects} className="mt-6" />

        {/* Other ways in */}
        <div className="mt-7 flex flex-col items-center gap-1.5">
          <span className="text-caption font-medium text-subtle-foreground">
            Or start from somewhere else
          </span>
          <div className="flex flex-wrap items-center justify-center gap-1">
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openAddProject("clone")}
            >
              <GitBranch />
              Clone repository
            </Button>
            <Button
              variant="ghost"
              size="sm"
              onClick={() => openAddProject("new")}
            >
              <Plus />
              New project
            </Button>
          </div>
        </div>

        <div className="mt-6"><LocalSessionImportEntry firstRun /></div>
      </div>
    </div>
  );
}
