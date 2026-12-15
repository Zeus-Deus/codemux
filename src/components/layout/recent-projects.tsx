import { useEffect, useState } from "react";
import { Eyebrow } from "@/components/ui/eyebrow";
import { ProjectAvatar } from "@/components/ui/project-avatar";
import { openProjectAtPath } from "@/hooks/use-project-actions";
import { shortenPath } from "@/lib/shorten-path";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { useHomeDir } from "@/stores/app-store";
import { dbGetRecentProjects, listDirectory } from "@/tauri/commands";
import { useProjectAppearance } from "./use-project-appearance";
import { describeError } from "@/lib/describe-error";

export interface RecentProject {
  path: string;
  name: string;
}

const RECENT_PROJECT_LIMIT = 5;

export function useRecentProjects(enabled: boolean): RecentProject[] {
  const homeDir = useHomeDir();
  const [projects, setProjects] = useState<RecentProject[]>([]);
  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    dbGetRecentProjects(RECENT_PROJECT_LIMIT + 1)
      .then((rows) => {
        if (cancelled) return;
        setProjects(
          (rows ?? [])
            .filter((row) => row.path !== homeDir)
            .slice(0, RECENT_PROJECT_LIMIT)
            .map(({ path, name }) => ({ path, name })),
        );
      })
      .catch(() => {
        if (!cancelled) setProjects([]);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, homeDir]);
  return projects;
}

export function RecentProjectList({
  projects,
  onOpened,
  className,
}: {
  projects: RecentProject[];
  onOpened?: (path: string) => void;
  className?: string;
}) {
  const [openingPath, setOpeningPath] = useState<string | null>(null);
  const [missingPaths, setMissingPaths] = useState<ReadonlySet<string>>(
    () => new Set(),
  );
  const visible = projects.filter((project) => !missingPaths.has(project.path));
  if (visible.length === 0) return null;

  const open = async (project: RecentProject) => {
    if (openingPath) return;
    setOpeningPath(project.path);
    try {
      try {
        await listDirectory(project.path);
      } catch (err) {
        toast.error(
          `Couldn't open ${project.name} at ${project.path}: ${describeError(err)}`,
        );
        setMissingPaths((prev) => new Set(prev).add(project.path));
        return;
      }
      const result = await openProjectAtPath(project.path);
      if (result.success) onOpened?.(project.path);
    } catch (err) {
      toast.error(`Couldn't open ${project.name}: ${describeError(err)}`);
    } finally {
      setOpeningPath(null);
    }
  };

  return (
    <section
      aria-label="Recent projects"
      className={cn("flex w-full flex-col gap-1", className)}
    >
      <Eyebrow className="px-2">Recent</Eyebrow>
      <ul className="flex flex-col">
        {visible.map((project) => (
          <li key={project.path}>
            <RecentProjectRow
              project={project}
              disabled={openingPath !== null}
              onOpen={() => void open(project)}
            />
          </li>
        ))}
      </ul>
    </section>
  );
}

function RecentProjectRow({
  project,
  disabled,
  onOpen,
}: {
  project: RecentProject;
  disabled: boolean;
  onOpen: () => void;
}) {
  const homeDir = useHomeDir();
  const { customColor, imageUrl, imageVersion } = useProjectAppearance(
    project.path,
  );
  return (
    <button
      type="button"
      onClick={onOpen}
      disabled={disabled}
      title={project.path}
      className="flex h-8 w-full min-w-0 items-center gap-2.5 rounded-sm px-2 text-left text-body-sm transition-colors duration-150 hover:bg-sel disabled:text-subtle-foreground"
    >
      <ProjectAvatar
        name={project.name}
        color={customColor}
        imageUrl={imageUrl}
        cacheBust={imageVersion}
        size="md"
        shape="circle"
      />
      <span className="max-w-[60%] truncate font-medium text-foreground">
        {project.name}
      </span>
      <span className="ml-auto min-w-0 truncate font-mono text-caption text-subtle-foreground">
        {shortenPath(project.path, homeDir)}
      </span>
    </button>
  );
}
