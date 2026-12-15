import { useState } from "react";
import { Check, ChevronDown, Folder, FolderOpen, FolderPlus } from "lucide-react";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ProjectTag } from "@/components/ui/project-tag";
import { MenuKeycap } from "@/components/ui/menu-chrome";
import type { ProjectGroup } from "@/stores/app-store";
import { useProjectActions } from "@/hooks/use-project-actions";
import { useProjectAppearance } from "./use-project-appearance";

export function ProjectMiniAvatar({ name, path }: { name: string; path: string }) {
  const appearance = useProjectAppearance(path);
  return <ProjectTag name={name} color={appearance.customColor} />;
}

const FILTER_ROW = "h-7.5 gap-2.5 rounded-sm px-2 text-body-sm";
const FILTER_ICON = "size-3.5 shrink-0 text-muted-foreground";

function FilterCount({ count }: { count: number }) {
  if (count <= 0) return null;
  return (
    <span className="shrink-0 text-label tabular-nums text-subtle-foreground">
      {count}
    </span>
  );
}

interface ProjectFilterItemProps {
  name: string;
  path: string;
  count: number;
  active: boolean;
  onSelect: () => void;
}

function ProjectFilterItem({
  name,
  path,
  count,
  active,
  onSelect,
}: ProjectFilterItemProps) {
  return (
    <DropdownMenuItem
      onClick={onSelect}
      aria-label={name}
      role="menuitemradio"
      aria-checked={active}
      className={cn(FILTER_ROW, active && "font-medium text-foreground")}
    >
      <ProjectMiniAvatar name={name} path={path} />
      <span className="min-w-0 flex-1 truncate">{name}</span>
      <FilterCount count={count} />
      <span className="size-4 shrink-0" aria-hidden>
        {active && <Check className="size-3.5" />}
      </span>
    </DropdownMenuItem>
  );
}

export function computeProjectCounts(
  projectGroups: ProjectGroup[],
  settledIds: ReadonlySet<string>,
  snoozedIds: ReadonlySet<string>,
): { map: Map<string, number>; total: number } {
  const map = new Map<string, number>();
  let total = 0;
  for (const group of projectGroups) {
    let count = 0;
    for (const ws of group.workspaces) {
      if (
        ws.pinned_at != null ||
        (!settledIds.has(ws.workspace_id) && !snoozedIds.has(ws.workspace_id))
      ) {
        count += 1;
      }
    }
    map.set(group.projectPath, count);
    total += count;
  }
  return { map, total };
}

interface SidebarProjectFilterProps {
  projectGroups: ProjectGroup[];
  counts: { map: Map<string, number>; total: number };
  filter: string | null;
  filterName: string | null;
  setFilter: (projectPath: string | null) => void;
}

export function SidebarProjectFilter({
  projectGroups,
  counts,
  filter,
  filterName,
  setFilter,
}: SidebarProjectFilterProps) {
  const { openProject, openAddProject } = useProjectActions();
  const [filterMenuOpen, setFilterMenuOpen] = useState(false);

  return (
    <DropdownMenu open={filterMenuOpen} onOpenChange={setFilterMenuOpen}>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Filter by project"
          data-project-filter
          className={cn(
            "mr-auto -ml-1.5 flex h-7 min-w-0 shrink items-center gap-1.5 rounded-sm px-1.5",
            "bg-transparent text-body font-semibold text-foreground",
            "transition-colors duration-150 hover:bg-sel data-[state=open]:bg-sel",
          )}
        >
          {filter !== null && (
            <ProjectMiniAvatar name={filterName ?? ""} path={filter} />
          )}
          <span className="min-w-0 truncate text-left">
            {filter === null ? "All projects" : filterName}
          </span>
          <ChevronDown
            className={cn(
              "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-150",
              filterMenuOpen && "rotate-180",
            )}
          />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side="bottom"
        align="start"
        className="flex max-h-[min(21rem,var(--radix-dropdown-menu-content-available-height))] w-[248px] flex-col overflow-y-hidden p-0"
      >
        <div className="shrink-0 px-1.5 pt-1.5">
          <DropdownMenuItem
            onClick={() => setFilter(null)}
            aria-label="All projects"
            role="menuitemradio"
            aria-checked={filter === null}
            className={cn(FILTER_ROW, filter === null && "font-medium text-foreground")}
          >
            <Folder className={FILTER_ICON} />
            <span className="min-w-0 flex-1 truncate">All projects</span>
            <FilterCount count={counts.total} />
            <span className="size-4 shrink-0" aria-hidden>
              {filter === null && <Check className="size-3.5" />}
            </span>
          </DropdownMenuItem>
        </div>
        <div className="thin-scrollbar min-h-0 flex-1 overflow-y-auto px-1.5 py-1">
          {projectGroups.map((group) => (
            <ProjectFilterItem
              key={group.projectPath}
              name={group.projectName}
              path={group.projectPath}
              count={counts.map.get(group.projectPath) ?? 0}
              active={filter === group.projectPath}
              onSelect={() => setFilter(group.projectPath)}
            />
          ))}
        </div>
        <div className="shrink-0 px-1.5 pt-1 pb-1.5">
          <DropdownMenuItem
            onClick={() => openProject()}
            className={FILTER_ROW}
          >
            <FolderOpen className={FILTER_ICON} />
            <span className="min-w-0 flex-1 truncate">Open existing project</span>
            <MenuKeycap actionId="openProject" />
          </DropdownMenuItem>
          <DropdownMenuItem
            onClick={() => openAddProject("new")}
            className={FILTER_ROW}
          >
            <FolderPlus className={FILTER_ICON} />
            <span className="min-w-0 flex-1 truncate">Create or clone project</span>
          </DropdownMenuItem>
        </div>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
