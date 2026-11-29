import { useState, useEffect, useMemo } from "react";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import { Check, ChevronDown, FolderOpen, FolderPlus } from "lucide-react";
import {
  useAppStore,
  useHomeDir,
  useProjectGroupedWorkspaces,
} from "@/stores/app-store";
import { useHosts } from "@/stores/hosts-store";
import { basename } from "@/lib/path";
import { dbGetRecentProjects } from "@/tauri/commands";
import { useProjectAppearance } from "@/components/layout/use-project-appearance";
import { useProjectActions } from "@/hooks/use-project-actions";
import { ProjectTag } from "@/components/ui/project-tag";

interface ProjectPickerProps {
  value: string | null;
  onChange: (path: string, name: string) => void;
}

interface RecentProject {
  path: string;
  name: string;
}

/** A project's tag in its own colour, read from the shared appearance
 *  store the sidebar uses. */
function PickerProjectTag({ name, path }: { name: string; path: string }) {
  const appearance = useProjectAppearance(path);
  return <ProjectTag name={name} color={appearance.customColor} />;
}

export function ProjectPicker({ value, onChange }: ProjectPickerProps) {
  const [open, setOpen] = useState(false);
  const [recentProjects, setRecentProjects] = useState<RecentProject[]>([]);

  const workspaces = useAppStore((s) => s.appState?.workspaces ?? []);
  const homeDir = useHomeDir();
  // Pass hosts so a project that exists both locally and on a remote
  // host is disambiguated by host name (local stays clean, remote gets
  // a " · <host>" suffix) — matching the sidebar's labels.
  const hosts = useHosts();
  const projectGroups = useProjectGroupedWorkspaces(workspaces, homeDir, hosts);

  // Load recent projects when the popover opens.
  useEffect(() => {
    if (!open) return;
    let cancelled = false;
    dbGetRecentProjects(10)
      .catch(() => [] as RecentProject[])
      .then((recents) => {
        if (!cancelled) setRecentProjects(recents);
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const activeProjectPaths = useMemo(
    () => new Set(projectGroups.map((g) => g.projectPath)),
    [projectGroups],
  );

  const filteredRecent = useMemo(
    () => recentProjects.filter((p) => !activeProjectPaths.has(p.path)),
    [recentProjects, activeProjectPaths],
  );

  const selectedName = useMemo(() => {
    if (!value) return null;
    const group = projectGroups.find((g) => g.projectPath === value);
    if (group) return group.projectName;
    const recent = recentProjects.find((p) => p.path === value);
    if (recent) return recent.name;
    return basename(value);
  }, [value, projectGroups, recentProjects]);

  const { openProject, openAddProject } = useProjectActions();

  const handleOpenProject = async () => {
    setOpen(false);
    const result = await openProject();
    if (result.success && result.path && result.name) {
      onChange(result.path, result.name);
    }
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label={`Project: ${selectedName || "none"}`}
          className="-mx-1.5 inline-flex h-7 min-w-0 items-center gap-1.75 rounded-sm px-1.5 text-body-sm text-foreground transition-colors duration-100 hover:bg-sel"
        >
          {selectedName ? (
            <PickerProjectTag name={selectedName} path={value ?? ""} />
          ) : (
            <FolderOpen className="size-3.5 text-muted-foreground" />
          )}
          <span className="max-w-[160px] truncate">
            {selectedName || "Select project"}
          </span>
          <ChevronDown className="size-3 text-subtle-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent className="w-60 p-0" align="start">
        <Command>
          <CommandInput placeholder="Search projects..." className="h-8" />
          <CommandList className="max-h-72" onWheel={(e) => e.stopPropagation()}>
            <CommandEmpty>No projects found.</CommandEmpty>
            {projectGroups.length > 0 && (
              <CommandGroup heading="Active">
                {projectGroups.map((g) => (
                  <CommandItem
                    key={g.projectPath}
                    value={g.projectPath}
                    onSelect={() => {
                      onChange(g.projectPath, g.projectName);
                      setOpen(false);
                    }}
                  >
                    <PickerProjectTag name={g.projectName} path={g.projectPath} />
                    <span className="flex-1 truncate">{g.projectName}</span>
                    {value === g.projectPath && (
                      <Check className="ml-auto size-3.5 text-foreground" />
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {filteredRecent.length > 0 && (
              <CommandGroup heading="Recent">
                {filteredRecent.map((p) => (
                  <CommandItem
                    key={p.path}
                    value={p.path}
                    onSelect={() => {
                      onChange(p.path, p.name);
                      setOpen(false);
                    }}
                  >
                    <PickerProjectTag name={p.name} path={p.path} />
                    <span className="flex-1 truncate">{p.name}</span>
                    {value === p.path && (
                      <Check className="ml-auto size-3.5 text-foreground" />
                    )}
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
          </CommandList>
          <div className="px-1 pb-1">
            <button
              type="button"
              onClick={handleOpenProject}
              className="flex h-8 w-full items-center gap-2.5 rounded-sm px-2 text-body-sm text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
            >
              <FolderOpen className="size-3.5" />
              Open project
            </button>
            <button
              type="button"
              onClick={() => {
                setOpen(false);
                openAddProject("new");
              }}
              className="flex h-8 w-full items-center gap-2.5 rounded-sm px-2 text-body-sm text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
            >
              <FolderPlus className="size-3.5" />
              New project
            </button>
          </div>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
