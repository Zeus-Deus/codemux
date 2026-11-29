import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { AlarmClock, ChevronRight, Plus } from "lucide-react";
import { cn } from "@/lib/utils";
import { ProjectTag } from "@/components/ui/project-tag";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { Eyebrow } from "@/components/ui/eyebrow";
import { Collapse } from "@/components/ui/collapse";
import { PresenceList, PresenceRow } from "@/components/ui/presence";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  SidebarGroup,
  SidebarGroupAction,
  SidebarGroupLabel,
  SidebarMenu,
  SidebarMenuAction,
  SidebarMenuItem,
  SidebarMenuSub,
  SidebarMenuSubItem,
} from "@/components/ui/sidebar";
import {
  selectActiveWorkspaceId,
  useAppStore,
  useHomeDir,
  useProjectGroupedWorkspaces,
} from "@/stores/app-store";
import { useHosts } from "@/stores/hosts-store";
import { useUIStore } from "@/stores/ui-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import {
  resolveSettledTimestamp,
  useSidebarInboxStore,
} from "@/stores/sidebar-inbox-store";
import {
  formatElapsed,
  PERMISSION_BLOCKER_FALLBACK,
  permissionBlockerText,
} from "@/stores/sidebar-density-store";
import {
  selectSidebarShowGitStats,
  useSettingsStore,
} from "@/stores/settings-store";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { launchAgentChatPane } from "@/lib/agent-chat/launch-pane";
import { createEmptyWorkspace } from "@/tauri/commands";
import { getWorkspaceProviders, getWorkspaceStatus } from "@/lib/pane-status";
import { useCoarseClock } from "@/lib/use-coarse-clock";
import type { ActivePaneStatus, WorkspaceSnapshot } from "@/tauri/types";
import { useProjectAppearance } from "./use-project-appearance";
import { WorkspaceInboxMenu } from "./workspace-inbox-menu";
import { WorkspaceHoverCard } from "./workspace-hover-card";
import { isRowActivationKey } from "./sidebar-row-activation";
import {
  PROJECT_TAG_FILL,
  RowDiff,
  SHELF_TOGGLE_LINE,
  RowLogos,
  RowPr,
  RowStatus,
} from "./sidebar-row-parts";
import { SidebarStickyHeader } from "./sidebar-sticky-header";
import { SidebarHeaderActions, useNewAgentAction } from "./sidebar-action-row";
import {
  SidebarProjectFilter,
  computeProjectCounts,
} from "./sidebar-project-filter";
import { PendingWorkspaceRow } from "./pending-workspace-row";
import {
  buildSidebarDraftCatalog,
  SidebarDraftBlock,
  useFrozenActiveDraftRow,
} from "./sidebar-draft-block";
import { formatTimeUntil } from "./sidebar-snooze";
import { setJumpTargets } from "./sidebar-inbox-jump";
import { isSnoozeable, isWorkspaceUnread } from "./sidebar-inbox";
import type { InboxRepo } from "./sidebar-inbox-card";
import { useSidebarViewStore } from "./sidebar-view-store";
import {
  buildProjectsModel,
  groupShelf,
  visibleLiveIds,
  type ProjectsRow,
  type ProjectsSection,
} from "./sidebar-projects-model";
import { usePluginSidebarLayout } from "@/components/plugins/plugin-sidebar-layout";
import { usePluginKnownProjects } from "@/components/plugins/known-projects";
import { pluginTreeRowKeys } from "@/components/plugins/native-tree";
import { PluginTreeSections, usePluginTreeLayout } from "@/components/plugins/PluginTreeSidebar";

/** Start a chat in a project, matching Ctrl+Shift+N: a lazy project draft
 *  when agent chat is on, otherwise (or with Shift) the New Workspace dialog. */
async function newChatInProject(projectPath: string, shiftKey: boolean) {
  const ui = useUIStore.getState();
  const flags = useFeatureFlags.getState();
  if (shiftKey || !flags.enableAgentChat) {
    ui.setShowNewWorkspaceDialog(true, projectPath);
    return;
  }
  if (flags.enableLazyWorkspaceCreation) {
    const store = useChatDraftStore.getState();
    const draft = store.getOrCreateProjectDraft(projectPath);
    store.setActiveDraft(draft.draftId);
    return;
  }
  try {
    const wsId = await createEmptyWorkspace(projectPath);
    await activateWorkspaceInteraction(wsId);
    await launchAgentChatPane(wsId, null, projectPath);
  } catch (err) {
    console.error("[sidebar] failed to open chat pane:", err);
    ui.setShowNewWorkspaceDialog(true, projectPath);
  }
}

/** The hover `+` on the Chats and project headers, laid over the shared
 *  sidebar action primitives: 24px with a 14px glyph, hidden until its
 *  header is hovered or contains keyboard focus, and visible on touch. The
 *  primitive's enlarged touch target (`after:`) is dropped so it never
 *  overlaps the header's own toggle. */
/** A quiet sentence-case group label above a section's rows. */
const GROUP_LABEL_CLASS = "h-7 items-end px-2 pb-1 pt-0";

const HEADER_PLUS_CLASS =
  "top-1 right-1 size-6 rounded-sm text-muted-foreground pointer-events-none opacity-0 transition-opacity duration-150 motion-reduce:transition-none after:hidden hover:bg-sel hover:text-foreground focus-visible:pointer-events-auto focus-visible:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100 [&>svg]:size-3.5";

interface ProjectRowProps {
  workspace: WorkspaceSnapshot;
  repo: InboxRepo;
  status: ActivePaneStatus | null;
  isActive: boolean;
  unread: boolean;
  /** Time text when no live status speaks: relative time since work, or
   *  time until a snooze wakes. */
  meta: string | null;
  /** Parked rows (settled / snoozed), shown in the shelf or under a project
   *  with nothing live. */
  parked: "settled" | "snoozed" | null;
  /** Settings → Appearance → Sidebar → Show git stats. */
  showGitStats: boolean;
}

/** One workspace row. A live row is the same two lines as the Activity
 *  view's (title and time; status, detail, PR and provider logos) without the
 *  project tag, which the group header already says. A parked row is one
 *  quiet line, like the Activity view's shelves. Memoized with primitive
 *  props, so a status flip on one workspace re-renders only that row. */
const ProjectRow = memo(function ProjectRow({
  workspace,
  repo,
  status,
  isActive,
  unread,
  meta,
  parked,
  showGitStats,
}: ProjectRowProps) {
  const id = workspace.workspace_id;
  const activate = () => {
    activateWorkspaceInteraction(id).catch(console.error);
  };
  // Settle / snooze guardrail shared with the inbox: live or blocked work can
  // never be parked, and a pin overrides parking.
  const canPark = workspace.pinned_at == null && isSnoozeable(status);
  // Bright vs dim, by the Activity view's rule: the open workspace, a
  // blocked or finished one and unread output are bright; quiet work, and
  // anything parked, is dim. Hover restores the title.
  const receded =
    !isActive &&
    !unread &&
    (parked !== null ||
      status === null ||
      status === "working" ||
      status === "monitoring");
  const blockerText = status === "permission" ? permissionBlockerText(workspace) : null;

  const title = (
    <span
      className={cn(
        "min-w-0 truncate text-body-sm transition-colors duration-150",
        receded
          ? "font-normal text-subtle-foreground group-hover/card:text-foreground group-focus-visible/card:text-foreground"
          : "font-semibold text-foreground",
      )}
    >
      {workspace.title}
    </span>
  );

  return (
    <WorkspaceInboxMenu
      workspace={workspace}
      repo={repo}
      settleAction={
        parked === "settled"
          ? {
              kind: "unsettle",
              onAction: () =>
                useSidebarInboxStore.getState().unsettle(id, "user"),
            }
          : parked === null && canPark
            ? {
                kind: "settle",
                onAction: () =>
                  useSidebarInboxStore
                    .getState()
                    .settle(id, workspace.last_active_at ?? undefined),
              }
            : undefined
      }
      snoozeAction={
        parked === "snoozed"
          ? {
              kind: "wake",
              offered: false,
              onSnooze: () => {},
              onWake: () =>
                useSidebarInboxStore.getState().unsnooze(id, "user"),
            }
          : parked === null && canPark
            ? {
                kind: "snooze",
                offered: true,
                onSnooze: (until) =>
                  useSidebarInboxStore.getState().snooze(id, until),
                onWake: () => {},
              }
            : undefined
      }
    >
      <div>
        <WorkspaceHoverCard workspace={workspace} repo={repo} status={status}>
          <div
            role="button"
            tabIndex={0}
            data-ws-id={id}
            data-projects-row={id}
            data-parked={parked ?? undefined}
            aria-current={isActive ? "page" : undefined}
            onClick={activate}
            onKeyDown={(e) => {
              if (!isRowActivationKey(e)) return;
              if (e.key === " ") e.preventDefault();
              activate();
            }}
            className={cn(
              "group/card min-w-0 cursor-pointer outline-none transition-colors duration-150 hover:bg-sel focus-visible:bg-sel",
              parked
                ? "flex h-7 items-center gap-2 rounded-sm px-2 [content-visibility:auto] [contain-intrinsic-size:auto_28px]"
                : "flex flex-col gap-0.75 rounded-control p-2 [content-visibility:auto] [contain-intrinsic-size:auto_54px]",
              isActive && "bg-sel",
            )}
          >
            {unread && <span className="sr-only">Unread: </span>}
            {parked ? (
              <>
                {parked === "snoozed" && (
                  <AlarmClock
                    aria-hidden
                    className="size-3.5 shrink-0 text-subtle-foreground"
                  />
                )}
                <span className="flex min-w-0 flex-1">{title}</span>
                {meta && (
                  <span
                    aria-label={parked === "snoozed" ? `Wakes in ${meta}` : undefined}
                    className="shrink-0 text-caption tabular-nums text-subtle-foreground"
                  >
                    {parked === "snoozed" ? `in ${meta}` : meta}
                  </span>
                )}
              </>
            ) : (
              <>
                <div className="flex h-5 min-w-0 items-center gap-2">
                  {title}
                  <span className="flex-1" />
                  {status === null && meta && (
                    <span className="shrink-0 text-caption tabular-nums text-subtle-foreground">
                      {meta}
                    </span>
                  )}
                </div>
                <div className="flex h-4.5 min-w-0 items-center gap-1.5 text-label">
                  <RowStatus status={status} />
                  <span className="min-w-0 flex-1 truncate text-muted-foreground">
                    {blockerText !== null &&
                      blockerText !== PERMISSION_BLOCKER_FALLBACK &&
                      blockerText}
                  </span>
                  {status === "review" && showGitStats && <RowDiff workspace={workspace} />}
                  <RowPr workspace={workspace} receded={receded} />
                  <RowLogos
                    providers={getWorkspaceProviders(workspace.surfaces)}
                    receded={receded}
                  />
                </div>
              </>
            )}
          </div>
        </WorkspaceHoverCard>
      </div>
    </WorkspaceInboxMenu>
  );
});

/** Project tag for a group header, resolving the project's colour. */
function GroupAvatar({ name, path }: { name: string; path: string }) {
  const appearance = useProjectAppearance(path);
  return <ProjectTag name={name} color={appearance.customColor} className={PROJECT_TAG_FILL} />;
}

function shelfLabel(settled: number, snoozed: number): string {
  if (snoozed === 0) return "Settled";
  if (settled === 0) return "Snoozed";
  return "Settled & snoozed";
}

const DAY_MS = 24 * 60 * 60 * 1000;

/** Long enough for `Collapse` to finish unfolding before a reveal scroll. */
const REVEAL_AFTER_MS = 260;

/** Settled-shelf paging: recent history first, the deep tail on request. */
const SHELF_INITIAL_COUNT = 10;
const SHELF_PAGE_COUNT = 25;

/** A footer disclosure ("N more projects", the Settled shelf): one of the
 *  quiet toggles on the line at the foot of the list. Its content opens
 *  above the line. */
function FooterToggle({
  open,
  label,
  count,
  onToggle,
  ...data
}: {
  open: boolean;
  label: string;
  count?: number;
  onToggle: () => void;
} & Record<`data-${string}`, string>) {
  return (
    <button
      type="button"
      aria-expanded={open}
      onClick={onToggle}
      {...data}
      className={cn(
        "flex h-6.5 min-w-0 items-center gap-1.5 rounded-sm px-2 text-left text-label transition-colors duration-100",
        open
          ? "bg-sel font-semibold text-foreground"
          : "text-muted-foreground hover:bg-sel hover:text-foreground",
      )}
    >
      <span className="min-w-0 truncate">{label}</span>
      {count !== undefined && (
        <span className="font-normal tabular-nums text-subtle-foreground">
          {count}
        </span>
      )}
    </button>
  );
}

export function SidebarProjectsView() {
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const paneStatuses = useAppStore((s) => s.appState?.pane_statuses);
  const allWorkspaces = useMemo(() => workspaces ?? [], [workspaces]);
  const activeDraftId = useChatDraftStore((s) => s.activeDraftId);
  const selectedWorkspaceId = useAppStore(selectActiveWorkspaceId) ?? "";
  const activeWorkspaceId = activeDraftId ? "" : selectedWorkspaceId;
  const homeDir = useHomeDir();
  const hosts = useHosts();
  const projectGroups = useProjectGroupedWorkspaces(allWorkspaces, homeDir, hosts);
  const sidebarDraftCatalog = useMemo(
    () => buildSidebarDraftCatalog(projectGroups, homeDir),
    [projectGroups, homeDir],
  );
  const pendingWorkspaces = useUIStore((s) => s.pendingWorkspaces);
  const expandProjectRequest = useUIStore((s) => s.expandProjectRequest);

  const loadInbox = useSidebarInboxStore((s) => s.load);
  // Rows only animate once the stored settled/snoozed lists have loaded, so
  // hydration never plays as a burst of rows opening and closing at boot.
  const rowMotion = useSidebarInboxStore((s) => s.loaded);
  const settled = useSidebarInboxStore((s) => s.settled);
  const snoozed = useSidebarInboxStore((s) => s.snoozed);
  const filter = useSidebarInboxStore((s) => s.filter);
  const setFilter = useSidebarInboxStore((s) => s.setFilter);
  const frozenActiveDraftRow = useFrozenActiveDraftRow(sidebarDraftCatalog, filter);

  const folded = useSidebarViewStore((s) => s.folded);
  const setFolded = useSidebarViewStore((s) => s.setFolded);

  const now = useCoarseClock(true);
  const showGitStats = useSettingsStore(selectSidebarShowGitStats);

  useEffect(() => {
    void loadInbox();
  }, [loadInbox]);

  // ── Derived data (memoized: the grouping only moves when its inputs do) ──

  const settledIds = useMemo(() => new Set(settled.map((e) => e.id)), [settled]);
  const snoozedIds = useMemo(() => new Set(snoozed.map((e) => e.id)), [snoozed]);
  const settledById = useMemo(
    () => new Map(settled.map((e) => [e.id, e] as const)),
    [settled],
  );
  const snoozedById = useMemo(
    () => new Map(snoozed.map((e) => [e.id, e] as const)),
    [snoozed],
  );
  const parkedIds = useMemo(
    () => new Set([...settledIds, ...snoozedIds]),
    [settledIds, snoozedIds],
  );
  const parkedAt = useMemo(() => {
    const map = new Map<string, number>();
    for (const e of settled) map.set(e.id, resolveSettledTimestamp(e));
    for (const e of snoozed) map.set(e.id, e.at);
    return map;
  }, [settled, snoozed]);
  const pendingPaths = useMemo(
    () => new Set(pendingWorkspaces.map((pw) => pw.projectPath)),
    [pendingWorkspaces],
  );

  const statusById = useMemo(() => {
    const map = new Map<string, ActivePaneStatus | null>();
    for (const ws of allWorkspaces) {
      map.set(
        ws.workspace_id,
        paneStatuses ? getWorkspaceStatus(ws.surfaces, paneStatuses) : null,
      );
    }
    return map;
  }, [allWorkspaces, paneStatuses]);

  // The lifecycle writes (resurface, wake, the wake timer) are made by
  // `useInboxLifecycle`, which runs whichever view is mounted. This override
  // only covers the frame between a status landing and that effect's store
  // write: a parked workspace whose agent is working or blocked shows as live
  // at once instead of flashing hidden first.
  const liveOverride = useMemo(() => {
    const out = new Set<string>();
    for (const id of parkedIds) {
      const status = statusById.get(id) ?? null;
      if (status === "working" || status === "permission") out.add(id);
    }
    return out;
  }, [parkedIds, statusById]);

  const storedIndex = useMemo(() => {
    const map = new Map<string, number>();
    allWorkspaces.forEach((ws, i) => map.set(ws.workspace_id, i));
    return map;
  }, [allWorkspaces]);

  // A plugin's declared view only changes the grouping's rules: when quiet
  // projects fold away, and whether projects without workspaces get a heading.
  const pluginLayout = usePluginSidebarLayout();
  const declared = pluginLayout.view;
  // Empty projects come from every project Codemux knows (open and archived
  // workspaces), the registry plugins see, never a truncated recent list.
  const knownProjects = usePluginKnownProjects();
  const showEmptyProjects = declared?.emptyProjects === "show";
  const quietAfterMs = declared ? (declared.quietAfterDays === undefined ? null : declared.quietAfterDays * DAY_MS) : undefined;
  const emptyProjects = useMemo(() => {
    if (!showEmptyProjects) return undefined;
    const byRoot = new Map<string, { name: string; path: string }>();
    for (const project of knownProjects) {
      if (!byRoot.has(project.root)) byRoot.set(project.root, { name: project.title, path: project.root });
    }
    return [...byRoot.values()];
  }, [showEmptyProjects, knownProjects]);

  const model = useMemo(
    () =>
      buildProjectsModel({
        projectGroups,
        homeDir,
        storedIndex,
        parkedIds,
        liveOverride,
        filter,
        parkedAt,
        activeWorkspaceId,
        forcePaths: pendingPaths,
        quietAfterMs,
        emptyProjects,
        now,
      }),
    [
      projectGroups,
      homeDir,
      storedIndex,
      parkedIds,
      liveOverride,
      filter,
      parkedAt,
      activeWorkspaceId,
      pendingPaths,
      quietAfterMs,
      emptyProjects,
      now,
    ],
  );

  // A plugin tree, when one is chosen and served, arranges the same live rows;
  // until then (or when it can't be read) the built-in grouping shows.
  const treeKey = pluginLayout.selected?.kind === "tree" ? pluginLayout.selected.key : null;
  const treeLayout = usePluginTreeLayout({
    nodes: pluginLayout.nodes,
    treeKey,
    model,
    projectGroups,
    allWorkspaces,
    activeWorkspaceId,
  });

  // Interned `{name, path}` per project so memoized rows keep a stable `repo`.
  const repoIntern = useRef(new Map<string, InboxRepo>());
  const repoByWorkspace = useMemo(() => {
    const intern = repoIntern.current;
    const map = new Map<string, InboxRepo>();
    for (const group of projectGroups) {
      const key = `${group.projectName}\n${group.projectPath}`;
      let repo = intern.get(key);
      if (!repo) {
        repo = { name: group.projectName, path: group.projectPath };
        intern.set(key, repo);
      }
      for (const ws of group.workspaces) map.set(ws.workspace_id, repo);
    }
    return map;
  }, [projectGroups]);

  const projectCounts = useMemo(
    () => computeProjectCounts(projectGroups, settledIds, snoozedIds),
    [projectGroups, settledIds, snoozedIds],
  );
  const filterName = filter
    ? projectGroups.find((g) => g.projectPath === filter)?.projectName ?? null
    : null;

  // Same fallback as the inbox: a filtered project that vanished resets the
  // filter instead of leaving an unexplained empty list.
  const appStateLoaded = useAppStore((s) => s.appState !== null);
  useEffect(() => {
    if (!appStateLoaded || filter === null) return;
    if (projectGroups.some((g) => g.projectPath === filter)) return;
    setFilter(null);
  }, [appStateLoaded, filter, projectGroups, setFilter]);

  // The Needs-you strip asks a folded group to open before it scrolls to the
  // blocked row. Consume the one-shot request.
  useEffect(() => {
    if (!expandProjectRequest) return;
    if (folded[expandProjectRequest]) setFolded(expandProjectRequest, false);
    useUIStore.getState().clearExpandProjectRequest(expandProjectRequest);
  }, [expandProjectRequest, folded, setFolded]);

  // Alt+1..9 targets the visible live rows in this view's order.
  const jumpKey = (treeLayout ? pluginTreeRowKeys(treeLayout.sections) : visibleLiveIds(model, folded)).join(" ");
  useEffect(() => {
    setJumpTargets(jumpKey ? jumpKey.split(" ") : []);
  }, [jumpKey]);
  useEffect(() => () => setJumpTargets([]), []);

  // A project with nothing live opens onto its parked rows. That fold is
  // session-only and starts closed, unlike the persisted fold of live groups.
  const [openQuiet, setOpenQuiet] = useState<ReadonlySet<string>>(new Set());
  const setQuietOpen = useCallback((path: string, folded: boolean) => {
    setOpenQuiet((prev) => {
      const next = new Set(prev);
      if (folded) next.delete(path);
      else next.add(path);
      return next;
    });
  }, []);
  // The footer disclosures, also session-only and closed on launch.
  const [moreOpen, setMoreOpen] = useState(false);
  const [shelfOpen, setShelfOpen] = useState(false);
  const [shelfLimit, setShelfLimit] = useState(SHELF_INITIAL_COUNT);
  // The footer toggles stick to the bottom of a long list, so what they open
  // lands out of sight above them; bring it into view once it has unfolded.
  const moreRef = useRef<HTMLDivElement>(null);
  const shelfRef = useRef<HTMLDivElement>(null);
  const reveal = (ref: React.RefObject<HTMLDivElement | null>) => {
    window.setTimeout(() => {
      const reduceMotion =
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      ref.current?.scrollIntoView?.({
        block: "nearest",
        behavior: reduceMotion ? "auto" : "smooth",
      });
    }, REVEAL_AFTER_MS);
  };

  const statusOf = (id: string) => statusById.get(id) ?? null;
  const unreadOf = (ws: WorkspaceSnapshot) =>
    ws.workspace_id !== activeWorkspaceId &&
    isWorkspaceUnread(ws.last_active_at, ws.last_visited_at);
  const idleMeta = (ws: WorkspaceSnapshot) =>
    ws.last_active_at != null ? formatElapsed(now - ws.last_active_at) : null;

  // Rows are sidebar menu items; follow-up children sit in a
  // `SidebarMenuSub`, which draws the guide line. The sub list is pulled
  // back to the old geometry (15px indent, 6px gutter, no gap) so a child
  // row keeps its full 32px height and width.
  const renderRows = (
    rows: readonly ProjectsRow[],
    nested = false,
  ): React.ReactNode => (
    <PresenceList animate={rowMotion}>
      {rows.map((row) => {
        const ws = row.workspace;
        const repo = repoByWorkspace.get(ws.workspace_id);
        if (!repo) return null;
        const Item = nested ? SidebarMenuSubItem : SidebarMenuItem;
        return (
          <Item key={ws.workspace_id}>
            <PresenceRow>
              <ProjectRow
                workspace={ws}
                repo={repo}
                status={statusOf(ws.workspace_id)}
                isActive={ws.workspace_id === activeWorkspaceId}
                unread={unreadOf(ws)}
                meta={idleMeta(ws)}
                parked={null}
                showGitStats={showGitStats}
              />
              {row.children.length > 0 && (
                <SidebarMenuSub
                  data-ws-children={ws.workspace_id}
                  className="mx-0 ml-3.5 translate-x-0 gap-0 border-l-0 px-0 py-0"
                >
                  {renderRows(row.children, true)}
                </SidebarMenuSub>
              )}
            </PresenceRow>
          </Item>
        );
      })}
    </PresenceList>
  );

  const renderParkedRow = (ws: WorkspaceSnapshot) => {
    const repo = repoByWorkspace.get(ws.workspace_id);
    if (!repo) return null;
    const snoozeEntry = snoozedById.get(ws.workspace_id);
    const settledEntry = settledById.get(ws.workspace_id);
    const meta = snoozeEntry
      ? formatTimeUntil(snoozeEntry.until - now)
      : settledEntry
        ? formatElapsed(now - resolveSettledTimestamp(settledEntry))
        : null;
    return (
      <SidebarMenuItem key={ws.workspace_id}>
        <PresenceRow>
          <ProjectRow
            workspace={ws}
            repo={repo}
            status={statusOf(ws.workspace_id)}
            isActive={ws.workspace_id === activeWorkspaceId}
            unread={unreadOf(ws)}
            meta={meta}
            parked={snoozeEntry ? "snoozed" : "settled"}
            showGitStats={showGitStats}
          />
        </PresenceRow>
      </SidebarMenuItem>
    );
  };
  const renderParkedRows = (list: readonly WorkspaceSnapshot[]) => (
    <PresenceList animate={rowMotion}>{list.map(renderParkedRow)}</PresenceList>
  );

  /** Parked rows a section lists inline: all of them when it has nothing
   *  live and is open, otherwise only the open workspace, which never hides. */
  const inlineParked = (section: ProjectsSection, open: boolean) =>
    section.rows.length === 0 && open
      ? section.parked
      : section.parked.filter((ws) => ws.workspace_id === activeWorkspaceId);

  const pendingByProject = useMemo(() => {
    const map = new Map<string, typeof pendingWorkspaces>();
    for (const pw of pendingWorkspaces) {
      map.set(pw.projectPath, [...(map.get(pw.projectPath) ?? []), pw]);
    }
    return map;
  }, [pendingWorkspaces]);

  const hasNeedsYou = (rows: readonly ProjectsRow[]): boolean =>
    rows.some(
      (r) => statusOf(r.workspace.workspace_id) === "permission" || hasNeedsYou(r.children),
    );

  const isEmpty =
    model.chats === null &&
    model.projects.length === 0 &&
    model.quietProjects.length === 0 &&
    model.shelf.length === 0 &&
    pendingWorkspaces.length === 0;

  const renderProject = (project: ProjectsSection) => {
    const quiet = project.rows.length === 0;
    const open = quiet ? openQuiet.has(project.path) : folded[project.path] !== true;
    // A create in flight (or its failed row) is live work: it shows even
    // while a quiet project's history is closed.
    const pending =
      open || quiet ? (pendingByProject.get(project.path) ?? []) : [];
    const parked = inlineParked(project, open);
    const hasTail = pending.length > 0 || parked.length > 0;
    return (
      <SidebarMenuItem key={project.path} data-project-group={project.path}>
        <ProjectGroupHeader
          name={project.name}
          path={project.path}
          count={project.liveCount}
          meta={
            quiet && project.lastActiveAt !== null
              ? formatElapsed(now - project.lastActiveAt)
              : null
          }
          folded={!open}
          needsYou={!open && hasNeedsYou(project.rows)}
          onToggle={quiet ? setQuietOpen : setFolded}
        />
        {/* Live rows fold; the rows that show either way (a create in
            flight, the open workspace, a quiet project's history) sit in
            their own list below and enter or leave row by row. */}
        <Collapse open={open}>
          <SidebarMenu className={cn("pl-5", !hasTail && "pb-1")}>
            {renderRows(project.rows)}
          </SidebarMenu>
        </Collapse>
        <SidebarMenu className={cn("pl-5", hasTail && "pb-1")}>
          {pending.map((pw) => (
            <SidebarMenuItem key={pw.id}>
              <PendingWorkspaceRow pending={pw} />
            </SidebarMenuItem>
          ))}
          {renderParkedRows(parked)}
        </SidebarMenu>
      </SidebarMenuItem>
    );
  };

  const shelfSettledCount = model.shelf.filter((e) =>
    settledIds.has(e.workspace.workspace_id),
  ).length;
  // Grouped even while closed, so the shelf folds away with its rows.
  const shelfGroups = groupShelf(model.shelf, shelfLimit, activeWorkspaceId);
  const shelfHidden =
    model.shelf.length -
    shelfGroups.reduce((n, g) => n + g.workspaces.length, 0);

  return (
    <div className="flex flex-1 flex-col" data-sidebar-projects-view>
      <SidebarStickyHeader>
        <div className="flex h-8 min-w-0 items-center gap-0.5 pl-4 pr-2.5">
          <SidebarProjectFilter
            projectGroups={projectGroups}
            counts={projectCounts}
            filter={filter}
            filterName={filterName}
            setFilter={setFilter}
          />
          <SidebarHeaderActions />
        </div>
      </SidebarStickyHeader>

      <div className="flex flex-1 flex-col px-2 pt-3">
        <SidebarDraftBlock
          catalog={sidebarDraftCatalog}
          filterPath={filter}
          frozenActive={frozenActiveDraftRow}
        />

        {isEmpty && (
          <p className="px-2 py-6 text-center text-body-sm text-muted-foreground">
            {filterName ? `No workspaces in ${filterName}` : "No workspaces yet"}
          </p>
        )}

        {pluginLayout.notice && (
          <p role="status" data-plugin-tree-notice className="px-2 pb-1 text-label text-muted-foreground">
            {pluginLayout.notice}
          </p>
        )}

        {treeLayout && treeKey && (
          <SidebarGroup className="p-0">
            {/* Creates in flight are live work; the tree can't place them yet. */}
            {pendingWorkspaces.length > 0 && (
              <SidebarMenu className="pb-1">
                {pendingWorkspaces.map((pw) => (
                  <SidebarMenuItem key={pw.id}>
                    <PendingWorkspaceRow pending={pw} />
                  </SidebarMenuItem>
                ))}
              </SidebarMenu>
            )}
            <PluginTreeSections
              layout={treeLayout}
              treeKey={treeKey}
              title={pluginLayout.selected?.title ?? "Plugin layout"}
              renderRows={renderRows}
              renderProjectHeader={({ group, count, folded: treeFolded, rows, onToggle }) => (
                <ProjectGroupHeader
                  name={group.projectName}
                  path={group.projectPath}
                  count={count}
                  meta={null}
                  folded={treeFolded}
                  needsYou={treeFolded && hasNeedsYou(rows)}
                  onToggle={onToggle}
                />
              )}
            />
          </SidebarGroup>
        )}

        {!treeLayout && model.chats && (
          <SidebarGroup
            role="region"
            aria-label="Chats"
            data-projects-chats
            className="p-0 pb-2"
          >
            <ChatsHeader />
            <SidebarMenu>
              {renderRows(model.chats.rows)}
              {renderParkedRows(inlineParked(model.chats, false))}
            </SidebarMenu>
          </SidebarGroup>
        )}

        {!treeLayout && model.projects.length > 0 && (
          <SidebarGroup role="region" aria-label="Projects" className="p-0">
            <SidebarGroupLabel className={GROUP_LABEL_CLASS}>
              <Eyebrow>Projects</Eyebrow>
            </SidebarGroupLabel>
            <SidebarMenu>{model.projects.map(renderProject)}</SidebarMenu>
          </SidebarGroup>
        )}

        {((!treeLayout && model.quietProjects.length > 0) || model.shelf.length > 0) && (
          <>
          <div className="mt-auto flex flex-col">
            {/* Whatever the toggles below open lists here, above them. The
                toggles are a sibling, not a child, so their sticky box is
                bounded by the whole list and they stay at the bottom of the
                scroller wherever it is scrolled. */}
            {!treeLayout && model.quietProjects.length > 0 && (
              <SidebarGroup
                ref={moreRef}
                role="region"
                aria-label="More projects"
                className="scroll-mb-12 p-0"
              >
                <Collapse open={moreOpen}>
                  <SidebarMenu>{model.quietProjects.map(renderProject)}</SidebarMenu>
                </Collapse>
              </SidebarGroup>
            )}
            {model.shelf.length > 0 && (
              <SidebarGroup ref={shelfRef} role="region" aria-label="Settled" className="scroll-mb-12 p-0">
                <Collapse open={shelfOpen}>
                  {shelfGroups.map((g) => (
                    <div key={g.path} data-shelf-group={g.path}>
                      <div className="flex h-7 items-end px-2 pb-1">
                        <Eyebrow className="truncate">{g.name}</Eyebrow>
                      </div>
                      <SidebarMenu>{renderParkedRows(g.workspaces)}</SidebarMenu>
                    </div>
                  ))}
                  {shelfHidden > 0 && (
                    <button
                      type="button"
                      onClick={() => setShelfLimit((n) => n + SHELF_PAGE_COUNT)}
                      className="flex h-7 w-full items-center rounded-sm px-2 text-left text-label text-subtle-foreground transition-colors duration-150 hover:bg-sel hover:text-foreground"
                    >
                      Show {Math.min(shelfHidden, SHELF_PAGE_COUNT)} more
                    </button>
                  )}
                </Collapse>
              </SidebarGroup>
            )}
          </div>
            <div
              data-projects-footer-toggles
              data-sidebar-sticky-foot
              className={SHELF_TOGGLE_LINE}
            >
              {!treeLayout && model.quietProjects.length > 0 && (
                <FooterToggle
                  open={moreOpen}
                  label={`${model.quietProjects.length} more ${
                    model.quietProjects.length === 1 ? "project" : "projects"
                  }`}
                  onToggle={() => {
                    if (!moreOpen) reveal(moreRef);
                    setMoreOpen((v) => !v);
                  }}
                  data-more-projects-toggle=""
                />
              )}
              {model.shelf.length > 0 && (
                <FooterToggle
                  open={shelfOpen}
                  label={shelfLabel(
                    shelfSettledCount,
                    model.shelf.length - shelfSettledCount,
                  )}
                  count={model.shelf.length}
                  onToggle={() => {
                    // Reset paging on open, so a long shelf folds away whole.
                    if (!shelfOpen) {
                      setShelfLimit(SHELF_INITIAL_COUNT);
                      reveal(shelfRef);
                    }
                    setShelfOpen(!shelfOpen);
                  }}
                  data-settled-shelf-toggle=""
                />
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}

/** "Chats" section header with a hover `+` for a new home-directory chat —
 *  the same gesture as the header's New agent button. */
function ChatsHeader() {
  const handleNewAgent = useNewAgentAction();
  return (
    <SidebarGroupLabel className={cn("group/chats relative", GROUP_LABEL_CLASS)}>
      <Eyebrow className="flex-1">Chats</Eyebrow>
      <Tooltip>
        <TooltipTrigger asChild>
          <SidebarGroupAction
            aria-label="New chat"
            onClick={handleNewAgent}
            className={cn(
              HEADER_PLUS_CLASS,
              "right-1 top-0.5 group-hover/chats:pointer-events-auto group-hover/chats:opacity-100 group-focus-within/chats:pointer-events-auto group-focus-within/chats:opacity-100",
            )}
          >
            <Plus />
          </SidebarGroupAction>
        </TooltipTrigger>
        <TooltipContent side="bottom" shortcut="newAgent">
          New chat in home directory
        </TooltipContent>
      </Tooltip>
    </SidebarGroupLabel>
  );
}

const ProjectGroupHeader = memo(function ProjectGroupHeader({
  name,
  path,
  count,
  meta,
  folded,
  needsYou,
  onToggle,
}: {
  name: string;
  path: string;
  count: number;
  /** Shown in place of a zero count: time since the project's last
   *  activity. */
  meta: string | null;
  folded: boolean;
  /** Folded and hiding a workspace that is waiting on the user. */
  needsYou: boolean;
  onToggle: (path: string, folded: boolean) => void;
}) {
  return (
    <div className="group/proj relative grid h-8 grid-cols-[minmax(0,1fr)_auto] items-center rounded-control pr-1 transition-colors duration-150 hover:bg-sel">
      <button
        type="button"
        aria-expanded={!folded}
        aria-label={count > 0 ? `${name} (${count})` : name}
        data-project-header={path}
        onClick={() => onToggle(path, !folded)}
        className="col-start-1 row-start-1 flex h-full min-w-0 items-center gap-2 rounded-control pl-2 text-left outline-none focus-visible:bg-sel"
      >
        <ChevronRight
          aria-hidden
          className={cn(
            "size-3.5 shrink-0 text-subtle-foreground transition-transform duration-150 ease-drawer",
            !folded && "rotate-90",
          )}
        />
        <GroupAvatar name={name} path={path} />
        <span
          className={cn(
            "min-w-0 truncate text-body-sm",
            count > 0 ? "font-semibold text-foreground" : "font-medium text-muted-foreground",
          )}
        >
          {name}
        </span>
        {needsYou && (
          <span
            data-folded-needs-you
            title="A workspace in this project needs you"
            className="flex shrink-0 items-center gap-1 text-label font-semibold text-needs-you"
          >
            <StatusSymbol status="needs-you" size="sm" labelled={false} />
            <span aria-hidden>Needs you</span>
            <span className="sr-only">A workspace in this project needs you</span>
          </span>
        )}
      </button>
      {/* The count and create action share a cell, outside the fold toggle. */}
      <span
        aria-hidden
        className={cn(
          "pointer-events-none col-start-2 row-start-1 min-w-6 px-1 text-center text-caption tabular-nums text-subtle-foreground transition-opacity duration-150 motion-reduce:transition-none group-hover/proj:opacity-0 group-focus-within/proj:opacity-0 pointer-coarse:opacity-0",
        )}
      >
        {count > 0 ? count : meta}
      </span>
      <Tooltip>
        <TooltipTrigger asChild>
          <SidebarMenuAction
            aria-label={`New chat in ${name}`}
            onClick={(e) => void newChatInProject(path, e.shiftKey)}
            className={cn(
              HEADER_PLUS_CLASS,
              "static col-start-2 row-start-1 justify-self-center group-hover/proj:pointer-events-auto group-hover/proj:opacity-100 group-focus-within/proj:pointer-events-auto group-focus-within/proj:opacity-100",
            )}
          >
            <Plus />
          </SidebarMenuAction>
        </TooltipTrigger>
        <TooltipContent side="bottom" shortcut="newWorkspaceInProject" hint="Shift-click for a workspace">
          New chat in {name}
        </TooltipContent>
      </Tooltip>
    </div>
  );
});
