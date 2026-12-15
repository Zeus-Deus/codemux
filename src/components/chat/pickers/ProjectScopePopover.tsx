import {
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactElement,
} from "react";
import { ChevronDown, FolderPlus, Home } from "lucide-react";

import {
  Command,
  CommandGroup,
  CommandInput,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Sheet, SheetTrigger } from "@/components/ui/sheet";
import { MobilePickerContent } from "@/components/mobile/mobile-sheet";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { ProjectAvatar } from "@/components/ui/project-avatar";
import { useProjectActions } from "@/hooks/use-project-actions";
import { fuzzyFilter, fuzzyMatch } from "@/lib/fuzzy";
import { cn } from "@/lib/utils";
import {
  useAppStore,
  useHomeDir,
  useProjectGroupedWorkspaces,
  type ProjectGroup,
} from "@/stores/app-store";
import { useHosts } from "@/stores/hosts-store";
import { useSidebarInboxStore } from "@/stores/sidebar-inbox-store";
import type { DraftTarget } from "@/stores/chat-draft-store";
import { dbGetUiState } from "@/tauri/commands";
import type { WorkspaceSnapshot } from "@/tauri/types";

import { useDraftPickerFocus } from "./use-draft-picker-focus";
import { focusCmdkOnOpen } from "./focus-cmdk-root";
import {
  partitionProjectScopes,
  visibleSettledProjects,
} from "./project-scope-list";

const EMPTY_WORKSPACES: WorkspaceSnapshot[] = [];

const PICKER_ITEM =
  "flex h-7.5 min-h-7.5 w-full items-center gap-2.5 rounded-sm px-2 py-0 text-left text-body-sm text-foreground";
const CHECKED_ACCENT =
  "data-[checked=true]:font-semibold data-[checked=true]:[&>svg:last-child]:text-foreground";

interface ProjectAvatarState {
  color: string | null;
  image: string | null;
  imageVersion: string | null;
}
const EMPTY_AVATAR: ProjectAvatarState = { color: null, image: null, imageVersion: null };

export interface ProjectScopePopoverProps {
  trigger: ReactElement;
  onChangeTarget: (target: DraftTarget) => void;
  isHome: boolean;
  activeProjectPath: string | null;
  disabled?: boolean;
  side?: "top" | "bottom";
  align?: "start" | "center" | "end";
}

export function ProjectScopePopover({
  trigger,
  onChangeTarget,
  isHome,
  activeProjectPath,
  disabled,
  side = "top",
  align = "start",
}: ProjectScopePopoverProps) {
  const mobile = useMobileLayout();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [settledExpanded, setSettledExpanded] = useState(false);
  const [projectAvatars, setProjectAvatars] = useState<
    Record<string, ProjectAvatarState>
  >({});

  const homeDir = useHomeDir();
  const workspaces = useAppStore((s) => s.appState?.workspaces ?? EMPTY_WORKSPACES);
  const hosts = useHosts();
  const groups = useProjectGroupedWorkspaces(workspaces, homeDir, hosts);
  const { openProject } = useProjectActions();

  const settled = useSidebarInboxStore((s) => s.settled);
  const snoozed = useSidebarInboxStore((s) => s.snoozed);
  const activity = useSidebarInboxStore((s) => s.activity);
  const loadInbox = useSidebarInboxStore((s) => s.load);
  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  const projectGroups = useMemo(
    () => groups.filter((g) => g.projectPath !== homeDir),
    [groups, homeDir],
  );
  const sections = useMemo(
    () => partitionProjectScopes(projectGroups, settled, snoozed, activity),
    [projectGroups, settled, snoozed, activity],
  );

  const searching = query.trim() !== "";
  const scopeHaystack = useMemo(() => {
    const byPath = query.includes("/");
    return (g: ProjectGroup) => (byPath ? g.projectPath : g.projectName);
  }, [query]);
  const activeRows = useMemo(
    () => fuzzyFilter(sections.active, query, scopeHaystack),
    [sections.active, query, scopeHaystack],
  );
  const settledRows = useMemo(
    () => fuzzyFilter(sections.settled, query, scopeHaystack),
    [sections.settled, query, scopeHaystack],
  );
  const visibleSettled = useMemo(
    () =>
      visibleSettledProjects(settledRows, {
        expanded: settledExpanded,
        searching,
        activeProjectPath,
      }),
    [settledRows, settledExpanded, searching, activeProjectPath],
  );
  const hiddenSettledCount = settledRows.length - visibleSettled.length;
  const showSectionHeadings = sections.settled.length > 0;

  const homeVisible = fuzzyMatch("home directory ~", query.trim());
  const noMatches =
    !homeVisible && activeRows.length === 0 && settledRows.length === 0;

  const visibleAvatarPaths = useMemo(
    () => [...activeRows, ...visibleSettled].map((g) => g.projectPath),
    [activeRows, visibleSettled],
  );
  const avatarFetchGen = useRef(0);
  const fetchedAvatarPaths = useRef<Set<string>>(new Set());
  useEffect(() => {
    if (!open) return;
    avatarFetchGen.current += 1;
    fetchedAvatarPaths.current = new Set();
  }, [open]);
  useEffect(() => {
    if (!open) return;
    const pending = visibleAvatarPaths.filter(
      (path) => !fetchedAvatarPaths.current.has(path),
    );
    if (pending.length === 0) return;
    for (const path of pending) fetchedAvatarPaths.current.add(path);
    const gen = avatarFetchGen.current;
    void (async () => {
      const entries = await Promise.all(
        pending.map(async (path) => {
          const [color, image, imageVersion] = await Promise.all([
            dbGetUiState(`project.color:${path}`).catch(() => null),
            dbGetUiState(`project.image:${path}`).catch(() => null),
            dbGetUiState(`project.image.v:${path}`).catch(() => null),
          ]);
          return [
            path,
            {
              color: color || null,
              image: image || null,
              imageVersion: imageVersion || null,
            },
          ] as const;
        }),
      );
      if (avatarFetchGen.current !== gen) return;
      setProjectAvatars((prev) => ({ ...prev, ...Object.fromEntries(entries) }));
    })();
  }, [open, visibleAvatarPaths]);

  const handleOpenChange = (next: boolean) => {
    if (next && disabled) return;
    setOpen(next);
    if (!next) {
      setQuery("");
      setSettledExpanded(false);
    }
  };

  const { triggerRef, noteChoice, focusComposer } = useDraftPickerFocus();

  const handleSelectHome = () => {
    noteChoice();
    handleOpenChange(false);
    onChangeTarget({ kind: "home" });
  };

  const handleSelectProject = (targetProjectPath: string) => {
    noteChoice();
    handleOpenChange(false);
    onChangeTarget({ kind: "project", projectPath: targetProjectPath });
  };

  const renderProjectItem = (g: ProjectGroup) => {
    const active = g.projectPath === activeProjectPath;
    const avatar = projectAvatars[g.projectPath] ?? EMPTY_AVATAR;
    return (
      <CommandItem
        key={g.projectPath}
        value={g.projectPath}
        onSelect={() => handleSelectProject(g.projectPath)}
        className={cn(PICKER_ITEM, CHECKED_ACCENT)}
        data-checked={active ? "true" : undefined}
        data-project-path={g.projectPath}
      >
        <ProjectAvatar
          name={g.projectName}
          color={avatar.color}
          imageUrl={avatar.image}
          cacheBust={avatar.imageVersion}
          size="md"
          shape="square"
        />
        <span className="min-w-0 flex-1 truncate">{g.projectName}</span>
      </CommandItem>
    );
  };

  const picker = (
    <Command
      label="Search projects"
      shouldFilter={false}
      defaultValue={activeProjectPath ?? "home-directory"}
      loop
    >
      <CommandInput
        placeholder="Search projects…"
        autoCorrect="off"
        autoCapitalize="none"
        spellCheck={false}
        value={query}
        onValueChange={setQuery}
      />
      <CommandList
        className="max-h-70 min-h-0 flex-1 overflow-y-auto p-1.5 pb-0 thin-scrollbar"
        onWheel={(e) => e.stopPropagation()}
      >
        {noMatches && (
          <div className="px-2 py-3 text-center text-body-sm text-muted-foreground">
            No projects match “{query.trim()}”
          </div>
        )}
        {homeVisible && (
          <CommandItem
            value="home-directory"
            onSelect={handleSelectHome}
            className={cn(PICKER_ITEM, CHECKED_ACCENT)}
            data-checked={isHome ? "true" : undefined}
          >
            <span className="flex size-5 shrink-0 items-center justify-center rounded-sm bg-sel text-muted-foreground">
              <Home className="size-3" />
            </span>
            <span className="min-w-0 flex-1 truncate">
              Home (~)
            </span>
          </CommandItem>
        )}
        {activeRows.length > 0 && (
          <CommandGroup
            heading={showSectionHeadings ? "Active" : undefined}
          >
            {activeRows.map(renderProjectItem)}
          </CommandGroup>
        )}
        {visibleSettled.length > 0 && (
          <CommandGroup
            heading={
              // Spells out the thing the section title alone implies but
              // doesn't say: settling parks a workspace, it never closes
              // it, so these are still perfectly valid places to run.
              <span>
                Settled{" "}
                <span className="font-normal text-subtle-foreground">· still open</span>
              </span>
            }
          >
            {visibleSettled.map(renderProjectItem)}
            {hiddenSettledCount > 0 && (
              <CommandItem
                value="show-all-settled-projects"
                onSelect={() => setSettledExpanded(true)}
                className="h-7.5 min-h-7.5 gap-2.5 rounded-sm px-2 py-0 text-body-sm text-muted-foreground"
              >
                <ChevronDown className="size-3.5 shrink-0" />
                Show {hiddenSettledCount} more
              </CommandItem>
            )}
          </CommandGroup>
        )}
      </CommandList>
      {/* Outside the list, and never filtered: the escape hatch has
          to stay reachable precisely when nothing matched — and it
          must never scroll away behind a long project list. */}
      <div className="p-1.5">
        <button
          type="button"
          onClick={async () => {
            handleOpenChange(false);
            const result = await openProject();
            if (result.success && result.path) {
              handleSelectProject(result.path);
              // The popover closed before the folder picker opened, so
              // there is no close to hand focus over on.
              requestAnimationFrame(() => focusComposer());
            }
          }}
          className="flex h-7.5 w-full items-center gap-2.5 rounded-sm px-2 text-left text-body-sm text-muted-foreground transition-[color,background-color] duration-100 hover:bg-sel hover:text-foreground"
        >
          <FolderPlus className="size-3.5" />
          Open another project…
        </button>
      </div>
    </Command>
  );
  if (mobile) {
    return (
      <Sheet open={open} onOpenChange={handleOpenChange}>
        <SheetTrigger ref={triggerRef} asChild>{trigger}</SheetTrigger>
        <MobilePickerContent title="Choose project" onDismiss={() => handleOpenChange(false)}>
          {picker}
        </MobilePickerContent>
      </Sheet>
    );
  }

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger ref={triggerRef} asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        aria-label="Choose project"
        // Bounded by the space Radix actually has beside the trigger, so the
        // taller sectioned popover can't clip off a short window —
        // `CommandList` is the flex child that gives way.
        className="flex max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[calc(100vw-1.25rem)] flex-col p-0"
        align={align}
        side={side}
        collisionPadding={10}
        onOpenAutoFocus={focusCmdkOnOpen}
        onCloseAutoFocus={focusComposer}
      >
        {picker}
      </PopoverContent>
    </Popover>
  );
}
