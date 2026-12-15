import type { ReactNode } from "react";
import { FolderOpen, GitBranch, Plus } from "lucide-react";
import { MenuKeycap } from "@/components/ui/menu-chrome";
import {
  RecentProjectList,
  useRecentProjects,
} from "@/components/layout/recent-projects";
import { describeError } from "@/lib/describe-error";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { openDroppedFolder, useProjectActions } from "@/hooks/use-project-actions";
import { useFolderDrop } from "@/hooks/use-folder-drop";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useUIStore } from "@/stores/ui-store";
import { CHAT_COLUMN } from "./chat-column";

/**
 * The first-run ways to get a project: three actions under the composer
 * (Open folder, Clone repository, New project), each an icon, a title and
 * one quiet line, then recent projects once there are some. A folder
 * dropped anywhere on the window opens it.
 */
export function FirstProjectActions({
  onProjectOpened,
}: {
  onProjectOpened?: (projectPath: string) => void;
}) {
  const { openProject, openAddProject } = useProjectActions();
  const recentProjects = useRecentProjects(true);
  const dragging = useFolderDrop((path) => {
    // The Add project sheet takes drops itself while it is open.
    if (useUIStore.getState().addProjectSheet) return;
    void openDroppedFolder(path).then((opened) => {
      if (opened) onProjectOpened?.(path);
    });
  });

  const handleOpenProject = async () => {
    try {
      const result = await openProject();
      if (result.success && result.path) onProjectOpened?.(result.path);
    } catch (err) {
      toast.error(`Couldn't open the project: ${describeError(err)}`);
    }
  };

  return (
    <div data-first-project-actions className={cn(CHAT_COLUMN, "flex flex-col gap-6")}>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,12.5rem),1fr))] gap-x-2 gap-y-1">
        <ProjectTile
          icon={<FolderOpen />}
          label="Open folder"
          hint={
            dragging
              ? "Drop it to open it"
              : isRemoteClient()
                ? "Browse the host's folders"
                : "or drop one anywhere"
          }
          keycap={<MenuKeycap actionId="openProject" />}
          highlighted={dragging}
          onClick={() => void handleOpenProject()}
        />
        <ProjectTile
          icon={<GitBranch />}
          label="Clone repository"
          hint="GitHub or any git URL"
          onClick={() => openAddProject("clone")}
        />
        <ProjectTile
          icon={<Plus />}
          label="New project"
          hint="Empty, or scaffolded by an agent"
          onClick={() => openAddProject("new")}
        />
      </div>
      <RecentProjectList
        projects={recentProjects}
        onOpened={onProjectOpened}
      />
    </div>
  );
}

function ProjectTile({
  icon,
  label,
  hint,
  keycap,
  highlighted = false,
  onClick,
}: {
  icon: ReactNode;
  label: string;
  hint: string;
  keycap?: ReactNode;
  highlighted?: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      data-highlighted={highlighted || undefined}
      className={cn(
        "flex min-h-12.5 min-w-0 items-start gap-2.5 rounded-control p-2 text-left transition-[background-color] duration-100 hover:bg-sel",
        highlighted && "bg-sel",
      )}
    >
      <span className="mt-0.75 flex shrink-0 text-muted-foreground [&_svg]:size-4">
        {icon}
      </span>
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="flex min-w-0 items-baseline gap-2">
          <span className="truncate text-body font-semibold text-foreground">{label}</span>
          {keycap && <span className="flex shrink-0">{keycap}</span>}
        </span>
        <span className="truncate text-label text-subtle-foreground">{hint}</span>
      </span>
    </button>
  );
}
