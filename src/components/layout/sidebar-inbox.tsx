import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Layers } from "lucide-react";
import { openExternalUrl } from "@/lib/open-url";
import { cn } from "@/lib/utils";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ProjectTag } from "@/components/ui/project-tag";
import { SHELF_TOGGLE_LINE } from "./sidebar-row-parts";
import {
  selectActiveWorkspaceId,
  useAppStore,
  useHomeDir,
  useProjectGroupedWorkspaces,
} from "@/stores/app-store";
import { useHosts } from "@/stores/hosts-store";
import { useUIStore } from "@/stores/ui-store";
import { useQuestionAttention } from "@/stores/async-question-attention-store";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { toast } from "@/lib/toast";
import {
  useSidebarInboxStore,
  resolveSettledTimestamp,
} from "@/stores/sidebar-inbox-store";
import {
  useSettingsStore,
  selectSidebarShowGitStats,
  getTimeFormat,
} from "@/stores/settings-store";
import { getWorkspaceProviders, getWorkspaceStatus } from "@/lib/pane-status";
import { useCoarseClock } from "@/lib/use-coarse-clock";
import { useProjectAppearance } from "./use-project-appearance";
import {
  InboxElapsed,
  SidebarInboxCard,
  metaClusterWidth,
  type DelegatedChild,
  type InboxRepo,
} from "./sidebar-inbox-card";
import { SidebarStickyHeader } from "./sidebar-sticky-header";
import { PendingWorkspaceRow } from "./pending-workspace-row";
import { WorkspaceInboxMenu } from "./workspace-inbox-menu";
import {
  computeSnoozePresets,
  formatTimeUntil,
  type SnoozePreset,
} from "./sidebar-snooze";
import { WorkspaceHoverCard } from "./workspace-hover-card";
import { isRowActivationKey } from "./sidebar-row-activation";
import {
  normalizePrState,
  PrStatusIcon,
  prStatusSettledHoverClass,
  prStatusTextClass,
  type PrStatusState,
} from "@/components/github/pr-status-icon";
import { useChatDraftStore, type ChatDraft } from "@/stores/chat-draft-store";
import { useShallow } from "zustand/react/shallow";
import { SidebarCreatingCard } from "./sidebar-creating-card";
import {
  promotionStartedAt,
  selectNewWorkspaceDraftsInFlight,
} from "./new-workspace-sends";
import { setJumpTargets, MAX_JUMP_HINTS } from "./sidebar-inbox-jump";
import { subscribeInboxLifecycle } from "./inbox-lifecycle-events";
import { useJumpHintsVisible } from "./use-jump-hints-visible";
import type { ActivePaneStatus, WorkspaceSnapshot } from "@/tauri/types";
import {
  providerForWorkspace,
  providerRef,
  providerRefLabel,
} from "@/lib/source-control";
import {
  isSingleStack,
  prSetLabel,
  prSetSummary,
  prsDescribeThisCheckout,
  workspacePrs,
} from "@/lib/workspace-prs";
import {
  buildSidebarDraftCatalog,
  projectForDraft,
  SidebarDraftBlock,
  useFrozenActiveDraftRow,
  useVisibleSidebarDraftCount,
} from "./sidebar-draft-block";
import { Eyebrow } from "@/components/ui/eyebrow";
import { StatusIndicator } from "@/components/ui/status-indicator";
import { Button } from "@/components/ui/button";
import { PresenceList, PresenceRow } from "@/components/ui/presence";
import { useRemoteWorkspaces } from "@/environments/remote-workspaces";
import { retryEnvironmentConnection } from "@/environments/runtime";
import { useEnvironmentsStore } from "@/environments/store";
import { SidebarEmptyState } from "./sidebar-empty-state";
import { SidebarHeaderActions } from "./sidebar-action-row";
import { InboxDragList, SortableInboxCard } from "./sidebar-inbox-drag";
import { orderInboxWorkspaces } from "./sidebar-inbox-order";
import {
  SidebarProjectFilter,
  computeProjectCounts,
} from "./sidebar-project-filter";

const SETTLE_ANIM_MS = 200;
const ROW_IN_MS = 400;

const ARRIVE_MS = 600;

const SETTLED_INITIAL_COUNT = 10;
const SETTLED_PAGE_COUNT = 25;

export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function clampTimerDelay(ms: number): number {
  if (!Number.isFinite(ms) || ms <= 0) return 0;
  return Math.min(ms, MAX_TIMER_DELAY_MS);
}

export function compareNewestFirst(
  a: { storedIndex: number },
  b: { storedIndex: number },
): number {
  return b.storedIndex - a.storedIndex;
}

export function isWrappingUp(
  prState: PrStatusState | null,
  status: ActivePaneStatus | null,
  unread: boolean,
  prOnCurrentBranch = true,
): boolean {
  return prState === "open" && status === null && !unread && prOnCurrentBranch;
}

export function shouldAutoSettle(
  prState: PrStatusState | null,
  status: ActivePaneStatus | null,
  lastActivityAt: number | undefined,
  now: number,
  autoSettleDays: number | null,
  prOnCurrentBranch = true,
): boolean {
  if (status === "working" || status === "permission") return false;
  if (prOnCurrentBranch && (prState === "merged" || prState === "closed"))
    return true;
  if (autoSettleDays === null || lastActivityAt === undefined) return false;
  return now - lastActivityAt > autoSettleDays * 86_400_000;
}

export function nextWorkspaceAfterPark(
  parkedIds: readonly string[],
  activeWorkspaceId: string,
  activeIds: readonly string[],
): string | null {
  if (!parkedIds.includes(activeWorkspaceId)) return null;
  const index = activeIds.indexOf(activeWorkspaceId);
  if (index === -1) return null;
  const parked = new Set(parkedIds);
  for (let step = 1; step <= activeIds.length; step += 1) {
    const candidate = activeIds[(index + step) % activeIds.length];
    if (!parked.has(candidate)) return candidate;
  }
  return null;
}

export function isWorkspaceUnread(
  lastActiveAt: number | null | undefined,
  lastVisitedAt: number | null | undefined,
  manuallyMarked = false,
): boolean {
  if (manuallyMarked) return true;
  if (lastActiveAt == null) return false;
  return lastVisitedAt == null || lastActiveAt > lastVisitedAt;
}

export function effectiveActivityAt(
  backendAt: number | null | undefined,
  clientAt: number | undefined,
): number | undefined {
  return backendAt ?? clientAt;
}

export function isSnoozeable(status: ActivePaneStatus | null): boolean {
  return status !== "working" && status !== "permission";
}

export function selectRange(
  renderedIds: readonly string[],
  anchorId: string,
  targetId: string,
): string[] {
  const target = renderedIds.indexOf(targetId);
  if (target === -1) return [];
  const anchor = renderedIds.indexOf(anchorId);
  if (anchor === -1) return [targetId];
  const lo = Math.min(anchor, target);
  const hi = Math.max(anchor, target);
  return renderedIds.slice(lo, hi + 1);
}

type SelectMode = "single" | "toggle" | "range";

function selectModeFor(e: {
  metaKey: boolean;
  ctrlKey: boolean;
  shiftKey: boolean;
}): SelectMode {
  if (e.metaKey || e.ctrlKey) return "toggle";
  if (e.shiftKey) return "range";
  return "single";
}

function activateFromSidebar(workspaceId: string): void {
  activateWorkspaceInteraction(workspaceId).catch(console.error);
}

function ShelfToggle({
  label,
  count,
  open,
  onToggle,
  marker,
}: {
  label: string;
  count: number;
  open: boolean;
  onToggle: () => void;
  marker?: `data-${string}`;
}) {
  return (
    <button
      type="button"
      {...(marker ? { [marker]: "" } : {})}
      data-shelf-toggle={label}
      onClick={onToggle}
      aria-expanded={open}
      aria-label={`${label} (${count})`}
      className={cn(
        "flex h-6.5 shrink-0 items-center gap-1.5 rounded-sm px-2 text-label transition-colors duration-100",
        open
          ? "bg-sel font-semibold text-foreground"
          : "text-muted-foreground hover:bg-sel hover:text-foreground",
      )}
    >
      {label}
      <span className="font-normal tabular-nums text-subtle-foreground">{count}</span>
    </button>
  );
}

function ShelfLabel({ children }: { children: React.ReactNode }) {
  return (
    <h3 className="flex h-7 items-end px-2 pb-1">
      <Eyebrow>{children}</Eyebrow>
    </h3>
  );
}

interface SettledRowProps {
  workspace: WorkspaceSnapshot;
  repo: InboxRepo;
  isActive: boolean;
  selected: boolean;
  status: ActivePaneStatus | null;
  settledAt: number;
  unread: boolean;
  justSettled: boolean;
  onUnsettle: (workspaceId: string) => void;
  onSelect: (workspaceId: string, mode: SelectMode) => void;
  onMarkUnread: (workspaceId: string) => void;
}

const SettledRow = memo(function SettledRow({
  workspace,
  repo,
  isActive,
  selected,
  status,
  settledAt,
  unread,
  justSettled,
  onUnsettle,
  onSelect,
  onMarkUnread,
}: SettledRowProps) {
  const appearance = useProjectAppearance(repo.path);
  const prs = workspacePrs(workspace);
  const prSummary = prSetSummary(prs);
  const prState = prSummary.state ?? normalizePrState(workspace.pr_state);
  const primaryPr = prs[0] ?? null;
  const provider = providerForWorkspace(workspace);

  const dimmed =
    !isActive &&
    !selected &&
    !unread &&
    (status === "working" || status === "monitoring" || status === null);

  const handleClick = (e: React.MouseEvent) => {
    const mode = selectModeFor(e);
    onSelect(workspace.workspace_id, mode);
    if (mode !== "single") return;
    activateFromSidebar(workspace.workspace_id);
  };

  const handlePrClick = (e: React.MouseEvent) => {
    e.stopPropagation();
    if (primaryPr?.url) void openExternalUrl(primaryPr.url, { event: e });
  };

  return (
    <WorkspaceInboxMenu
      workspace={workspace}
      repo={repo}
      settleAction={{
        kind: "unsettle",
        onAction: () => onUnsettle(workspace.workspace_id),
      }}
      unreadAction={{
        onMarkUnread: () => onMarkUnread(workspace.workspace_id),
      }}
    >
    <div>
    <WorkspaceHoverCard workspace={workspace} repo={repo} status={status}>
    <div
      role="button"
      tabIndex={0}
      data-settled-row={workspace.workspace_id}
      data-selected={selected ? "true" : undefined}
      data-active={isActive ? "true" : undefined}
      aria-current={isActive ? "page" : undefined}
      onClick={handleClick}
      onKeyDown={(e) => {
        if (!isRowActivationKey(e)) return;
        if (e.key === " ") e.preventDefault();
        onSelect(workspace.workspace_id, "single");
        activateFromSidebar(workspace.workspace_id);
      }}
      className={cn(
        "group/settled grid h-7 cursor-pointer grid-cols-[auto_minmax(0,1fr)_48px_52px] items-center gap-1.5 rounded-sm px-2",
        "[content-visibility:auto] [contain-intrinsic-size:auto_28px]",
        "outline-none transition-colors duration-150 hover:bg-sel focus-visible:bg-sel",
        isActive && "bg-sel",
        selected && "bg-sel ring-1 ring-inset ring-line-strong",
        justSettled && "rise-in",
      )}
    >
      <ProjectTag
        name={repo.name}
        color={appearance.customColor}
        className={cn(
          "transition-opacity duration-150",
          dimmed &&
            "opacity-60 group-hover/settled:opacity-100 group-focus-within/settled:opacity-100",
        )}
      />
      <span
        className={cn(
          "min-w-0 truncate text-body-sm transition-colors duration-150",
          dimmed
            ? "text-subtle-foreground group-hover/settled:text-foreground group-focus-within/settled:text-foreground"
            : "font-medium text-foreground",
        )}
      >
        {workspace.title}
      </span>
      <div data-settled-pr-slot className="flex h-5 min-w-0 items-center">
        {prState && (
          <button
            type="button"
            onClick={handlePrClick}
            onAuxClick={(e) => {
              if (e.button === 1) handlePrClick(e);
            }}
            disabled={!primaryPr?.url}
            aria-label={
              prSummary.total > 1
                ? prSetLabel(provider, prs, prSummary)
                : primaryPr
                  ? primaryPr.url
                    ? `Open ${providerRefLabel(provider, primaryPr.number)} on ${provider.name} — ${prState}`
                    : `${providerRefLabel(provider, primaryPr.number)} — ${prState}`
                  : `${provider.nounTitle} — ${prState}`
            }
            className={cn(
              "flex h-5 min-w-0 items-center gap-0.5 whitespace-nowrap rounded-sm font-mono text-caption",
              "transition-colors duration-150",
              dimmed
                ? cn(
                    "text-subtle-foreground",
                    prStatusSettledHoverClass(prState),
                  )
                : prStatusTextClass(prState),
              primaryPr?.url
                ? "hover:underline hover:underline-offset-2"
                : "cursor-default",
            )}
          >
            {isSingleStack(prs) ? (
              <Layers
                aria-hidden
                data-pr-stack-icon
                className="size-3 shrink-0"
              />
            ) : (
              <PrStatusIcon
                state={prState}
                size={3}
                className="shrink-0 text-current"
              />
            )}
            {primaryPr && (
              <span className="truncate">
                {providerRef(provider, primaryPr.number)}
              </span>
            )}
          </button>
        )}
      </div>
      <div
        data-settled-meta-slot
        className="relative h-5 overflow-hidden whitespace-nowrap"
      >
        <span className="absolute inset-y-0 right-0 flex items-center text-caption tabular-nums text-subtle-foreground group-hover/settled:hidden group-focus-within/settled:hidden">
          <InboxElapsed since={settledAt} />
        </span>
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onUnsettle(workspace.workspace_id);
          }}
          aria-label={`Un-settle "${workspace.title}"`}
          className={cn(
            "absolute inset-0 hidden items-center justify-end border-none bg-transparent p-0",
            "text-caption font-medium text-muted-foreground transition-colors duration-150",
            "hover:text-foreground",
            "group-hover/settled:inline-flex group-focus-within/settled:inline-flex",
          )}
        >
          Un-settle
        </button>
      </div>
    </div>
    </WorkspaceHoverCard>
    </div>
    </WorkspaceInboxMenu>
  );
});

interface SnoozeRowProps {
  workspace: WorkspaceSnapshot;
  repo: InboxRepo;
  isActive: boolean;
  selected: boolean;
  status: ActivePaneStatus | null;
  until: number;
  onWake: (workspaceId: string) => void;
  onSelect: (workspaceId: string, mode: SelectMode) => void;
  onMarkUnread: (workspaceId: string) => void;
}

function SnoozeCountdown({ until }: { until: number }) {
  const timeUntil = formatTimeUntil(until - useCoarseClock(true));
  return (
    <span
      aria-label={`Wakes in ${timeUntil}`}
      className="shrink-0 text-caption tabular-nums text-subtle-foreground group-hover/snoozed:hidden group-focus-within/snoozed:hidden"
    >
      in {timeUntil}
    </span>
  );
}

const SnoozeRow = memo(function SnoozeRow({
  workspace,
  repo,
  isActive,
  selected,
  status,
  until,
  onWake,
  onSelect,
  onMarkUnread,
}: SnoozeRowProps) {
  const appearance = useProjectAppearance(repo.path);

  const handleClick = (e: React.MouseEvent) => {
    const mode = selectModeFor(e);
    onSelect(workspace.workspace_id, mode);
    if (mode !== "single") return;
    activateFromSidebar(workspace.workspace_id);
  };

  return (
    <WorkspaceInboxMenu
      workspace={workspace}
      repo={repo}
      snoozeAction={{
        kind: "wake",
        offered: false,
        onSnooze: () => {},
        onWake: () => onWake(workspace.workspace_id),
      }}
      unreadAction={{
        onMarkUnread: () => onMarkUnread(workspace.workspace_id),
      }}
    >
    <div>
    <WorkspaceHoverCard workspace={workspace} repo={repo} status={status}>
      <div
        role="button"
        tabIndex={0}
        data-snoozed-row={workspace.workspace_id}
        data-selected={selected ? "true" : undefined}
        data-active={isActive ? "true" : undefined}
        aria-current={isActive ? "page" : undefined}
        onClick={handleClick}
        onKeyDown={(e) => {
          if (!isRowActivationKey(e)) return;
          if (e.key === " ") e.preventDefault();
          onSelect(workspace.workspace_id, "single");
          activateFromSidebar(workspace.workspace_id);
        }}
        className={cn(
          "group/snoozed flex h-7 cursor-pointer items-center gap-2 rounded-sm px-2",
          "[content-visibility:auto] [contain-intrinsic-size:auto_28px]",
          "outline-none transition-colors duration-150 hover:bg-sel focus-visible:bg-sel",
          isActive && "bg-sel",
          selected && "bg-sel ring-1 ring-inset ring-line-strong",
        )}
      >
        <ProjectTag
          name={repo.name}
          color={appearance.customColor}
          className={cn("opacity-60 transition-opacity duration-150 group-hover/snoozed:opacity-100 group-focus-within/snoozed:opacity-100")}
        />
        <span
          className={cn(
            "min-w-0 flex-1 truncate text-body-sm transition-colors duration-150",
            isActive || selected
              ? "text-foreground"
              : "text-subtle-foreground group-hover/snoozed:text-foreground group-focus-within/snoozed:text-foreground",
          )}
        >
          {workspace.title}
        </span>
        <SnoozeCountdown until={until} />
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onWake(workspace.workspace_id);
          }}
          aria-label={`Wake "${workspace.title}" now`}
          className={cn(
            "hidden h-5 shrink-0 items-center border-none bg-transparent p-0",
            "text-caption font-medium text-muted-foreground transition-colors duration-150",
            "hover:text-foreground",
            "group-hover/snoozed:inline-flex group-focus-within/snoozed:inline-flex",
          )}
        >
          Wake now
        </button>
      </div>
    </WorkspaceHoverCard>
    </div>
    </WorkspaceInboxMenu>
  );
});

const ACTIVE_FOLLOW_MS = 1000;

function activeRowIn(root: HTMLElement | null, workspaceId: string): HTMLElement | null {
  const id = CSS.escape(workspaceId);
  return (
    root?.querySelector<HTMLElement>(
      `[data-inbox-card="${id}"],[data-settled-row="${id}"],[data-snoozed-row="${id}"]`,
    ) ?? null
  );
}

function EnvironmentApprovalRequests() {
  const requests = useEnvironmentsStore(useShallow((state) =>
    Object.values(state.environments).filter((view) =>
      view.status === "pending-approval" || view.status === "revoked"),
  ));
  if (requests.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1 pb-2" aria-label="Environment access requests">
      {requests.map(({ device, status, pendingBrowserLabel }) => (
        <li key={device.deviceId} className="flex flex-col gap-1 rounded-control px-2 py-1.5">
          {status === "revoked" ? (
            <div className="flex items-start justify-between gap-2">
              <p className="min-w-0 break-words text-label font-medium text-foreground">
                Access revoked on {device.name}
              </p>
              <Button
                type="button"
                size="sm"
                variant="outline"
                aria-label={`Retry access to ${device.name}`}
                onClick={() => retryEnvironmentConnection(device.deviceId)}
              >
                Retry
              </Button>
            </div>
          ) : (
            <StatusIndicator
              status="needs-you"
              showLabel
              size="sm"
              label={`Waiting for approval on ${device.name}`}
              className="min-w-0 text-label [&>span:last-child]:whitespace-normal [&>span:last-child]:break-words"
            />
          )}
          {pendingBrowserLabel && (
            <p className="text-label text-muted-foreground">{pendingBrowserLabel}</p>
          )}
        </li>
      ))}
    </ul>
  );
}

export function SidebarInbox() {
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const paneStatuses = useAppStore((s) => s.appState?.pane_statuses);
  const questionCounts = useQuestionAttention((s) => s.workspaces);
  const appStateLoaded = useAppStore((s) => s.appState !== null);
  const detectedPorts = useAppStore((s) => s.appState?.detected_ports);
  const runningPortByWorkspace = useMemo(() => {
    const map = new Map<string, number>();
    for (const p of detectedPorts ?? []) {
      if (!p.workspace_id) continue;
      const seen = map.get(p.workspace_id);
      if (seen === undefined || p.port < seen) map.set(p.workspace_id, p.port);
    }
    return map;
  }, [detectedPorts]);
  const allWorkspaces = useMemo(() => workspaces ?? [], [workspaces]);
  const activeDraftId = useChatDraftStore((s) => s.activeDraftId);
  const selectedWorkspaceId = useAppStore(selectActiveWorkspaceId) ?? "";
  const activeWorkspaceId = activeDraftId ? "" : selectedWorkspaceId;
  const homeDir = useHomeDir();
  const hosts = useHosts();
  const projectGroups = useProjectGroupedWorkspaces(allWorkspaces, homeDir, hosts);
  const remoteWorkspaces = useRemoteWorkspaces();
  const sidebarDraftCatalog = useMemo(
    () => buildSidebarDraftCatalog(projectGroups, homeDir),
    [projectGroups, homeDir],
  );
  const pendingWorkspaces = useUIStore((s) => s.pendingWorkspaces);

  const showGitStats = useSettingsStore(selectSidebarShowGitStats);

  const load = useSidebarInboxStore((s) => s.load);
  const rowMotion = useSidebarInboxStore((s) => s.loaded);
  const settled = useSidebarInboxStore((s) => s.settled);
  const snoozed = useSidebarInboxStore((s) => s.snoozed);
  const inboxOrder = useSidebarInboxStore((s) => s.order);
  const pinOverrides = useSidebarInboxStore((s) => s.pinOverrides);
  const reconcilePins = useSidebarInboxStore((s) => s.reconcilePins);
  const presentedWorkspaces = useMemo(() => allWorkspaces.map((ws) => {
    const pinned = pinOverrides[ws.workspace_id];
    return pinned === undefined || pinned === (ws.pinned_at != null) ? ws
      : { ...ws, pinned_at: pinned ? 0 : null };
  }), [allWorkspaces, pinOverrides]);
  useEffect(() => { if (appStateLoaded) reconcilePins(allWorkspaces); }, [allWorkspaces, appStateLoaded, reconcilePins, pinOverrides]);
  const filter = useSidebarInboxStore((s) => s.filter);
  const setFilter = useSidebarInboxStore((s) => s.setFilter);
  const remoteJumpId = useSidebarInboxStore((s) => s.remoteJumpId);
  const setRemoteJumpId = useSidebarInboxStore((s) => s.setRemoteJumpId);
  const frozenActiveDraftRow = useFrozenActiveDraftRow(
    sidebarDraftCatalog,
    filter,
  );
  const visibleDraftCount = useVisibleSidebarDraftCount(
    sidebarDraftCatalog,
    filter,
    frozenActiveDraftRow,
  );

  useEffect(() => {
    void load();
  }, [load]);

  const [leavingId, setLeavingId] = useState<string | null>(null);
  const [justSettledId, setJustSettledId] = useState<string | null>(null);
  const [justUnsettledId, setJustUnsettledId] = useState<string | null>(null);
  const [wrappingPreviewId, setWrappingPreviewId] = useState<string | null>(null);
  const inboxRef = useRef<HTMLDivElement>(null);
  const shelfTogglesRef = useRef<HTMLDivElement>(null);

  const [settledCollapsed, setSettledCollapsed] = useState(true);
  const [wrappingUpCollapsed, setWrappingUpCollapsed] = useState(false);
  const [snoozeCollapsed, setSnoozeCollapsed] = useState(true);

  const [wokeIds, setWokeIds] = useState<ReadonlySet<string>>(new Set());
  const [manualUnread, setManualUnread] = useState<ReadonlySet<string>>(new Set());
  const restorableReviewIdsRef = useRef(new Set<string>());
  useEffect(() => {
    if (!paneStatuses) return;
    const presentIds = new Set<string>();
    for (const ws of allWorkspaces) {
      const id = ws.workspace_id;
      presentIds.add(id);
      const status = getWorkspaceStatus(ws.surfaces, paneStatuses);
      if (status === "review") {
        restorableReviewIdsRef.current.add(id);
      } else if (status !== null) {
        restorableReviewIdsRef.current.delete(id);
      }
    }
    for (const id of restorableReviewIdsRef.current) {
      if (!presentIds.has(id)) restorableReviewIdsRef.current.delete(id);
    }
  }, [allWorkspaces, paneStatuses]);

  const [selectedIds, setSelectedIds] = useState<ReadonlySet<string>>(new Set());
  const [selectionAnchor, setSelectionAnchor] = useState<string | null>(null);
  const [bulkMenuAt, setBulkMenuAt] = useState<{ x: number; y: number } | null>(
    null,
  );

  useEffect(() => {
    if (!activeWorkspaceId) return;
    setWokeIds((prev) => {
      if (!prev.has(activeWorkspaceId)) return prev;
      const next = new Set(prev);
      next.delete(activeWorkspaceId);
      return next;
    });
    setManualUnread((prev) => {
      if (!prev.has(activeWorkspaceId)) return prev;
      const next = new Set(prev);
      next.delete(activeWorkspaceId);
      return next;
    });
  }, [activeWorkspaceId]);

  const [settledVisibleCount, setSettledVisibleCount] = useState(
    SETTLED_INITIAL_COUNT,
  );
  useEffect(() => {
    setSettledVisibleCount(SETTLED_INITIAL_COUNT);
    setSelectedIds(new Set());
    setSelectionAnchor(null);
  }, [filter]);
  const timeoutsRef = useRef<number[]>([]);
  const pendingSettleRef = useRef<{ id: string; workEndedAt?: number } | null>(
    null,
  );
  useEffect(
    () => () => {
      timeoutsRef.current.forEach((t) => window.clearTimeout(t));
      const pending = pendingSettleRef.current;
      if (pending !== null) {
        pendingSettleRef.current = null;
        useSidebarInboxStore.getState().settle(pending.id, pending.workEndedAt);
      }
    },
    [],
  );

  const inFlightDrafts = useChatDraftStore(
    useShallow(selectNewWorkspaceDraftsInFlight),
  );
  const [knownIds, setKnownIds] = useState<ReadonlySet<string> | null>(null);
  const [arrivedAt, setArrivedAt] = useState<ReadonlyMap<string, number>>(
    () => new Map(),
  );
  const [arrivingIds, setArrivingIds] = useState<ReadonlySet<string>>(
    () => new Set(),
  );

  useEffect(() => {
    if (!appStateLoaded) return;
    if (knownIds === null) {
      setKnownIds(new Set(allWorkspaces.map((w) => w.workspace_id)));
      return;
    }
    const added = allWorkspaces
      .map((w) => w.workspace_id)
      .filter((id) => !knownIds.has(id));
    if (added.length === 0) return;
    const at = Date.now();
    setKnownIds(new Set([...knownIds, ...added]));
    setArrivedAt((cur) => {
      const next = new Map(cur);
      for (const id of added) next.set(id, at);
      return next;
    });
    setArrivingIds((cur) => new Set([...cur, ...added]));
    timeoutsRef.current.push(
      window.setTimeout(() => {
        setArrivingIds((cur) => {
          const next = new Set(cur);
          for (const id of added) next.delete(id);
          return next;
        });
      }, ARRIVE_MS),
    );
  }, [appStateLoaded, allWorkspaces, knownIds]);

  const isNewcomer = (id: string) => knownIds !== null && !knownIds.has(id);

  const startingDraftByWorkspace = new Map<string, ChatDraft>();
  const creatingDrafts: ChatDraft[] = [];
  for (const draft of inFlightDrafts) {
    let workspaceId =
      draft.materializedTo?.workspaceId ??
      draft.promotedTo?.workspaceId ??
      null;
    if (workspaceId === null) {
      const startedAt = promotionStartedAt(draft.draftId);
      workspaceId =
        allWorkspaces.find((w) => {
          const id = w.workspace_id;
          if (startingDraftByWorkspace.has(id)) return false;
          if (isNewcomer(id)) return true;
          const at = arrivedAt.get(id);
          return startedAt !== undefined && at !== undefined && at >= startedAt;
        })?.workspace_id ?? null;
    }
    if (
      workspaceId !== null &&
      allWorkspaces.some((w) => w.workspace_id === workspaceId)
    ) {
      startingDraftByWorkspace.set(workspaceId, draft);
    } else if (draft.promoting) {
      creatingDrafts.push(draft);
    }
  }
  const visibleCreating = creatingDrafts
    .map((draft) => ({ draft, project: projectForDraft(draft, sidebarDraftCatalog) }))
    .filter(({ project }) => filter === null || project.path === filter);

  const arrivalOf = (id: string): "grow" | "handoff" | null => {
    if (!arrivingIds.has(id) && !isNewcomer(id)) return null;
    return startingDraftByWorkspace.has(id) ? "handoff" : "grow";
  };

  const markRowIn = (
    setter: (updater: (cur: string | null) => string | null) => void,
    workspaceId: string,
  ) => {
    setter(() => workspaceId);
    timeoutsRef.current.push(
      window.setTimeout(
        () => setter((cur) => (cur === workspaceId ? null : cur)),
        ROW_IN_MS,
      ),
    );
  };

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
      for (const ws of group.workspaces) {
        map.set(ws.workspace_id, repo);
      }
    }
    return map;
  }, [projectGroups]);

  const delegatedIntern = useRef(
    new Map<string, { sig: string; list: readonly DelegatedChild[] }>(),
  );

  const settledIds = useMemo(
    () => new Set(settled.map((e) => e.id)),
    [settled],
  );
  const snoozedIds = useMemo(
    () => new Set(snoozed.map((e) => e.id)),
    [snoozed],
  );

  const workspaceById = useMemo(() => {
    const map = new Map<string, WorkspaceSnapshot>();
    for (const ws of presentedWorkspaces) map.set(ws.workspace_id, ws);
    return map;
  }, [presentedWorkspaces]);

  const matchesFilter = (ws: WorkspaceSnapshot) =>
    !filter || repoByWorkspace.get(ws.workspace_id)?.path === filter;

  const statusOf = (ws: WorkspaceSnapshot): ActivePaneStatus | null => {
    const status = paneStatuses
      ? getWorkspaceStatus(ws.surfaces, paneStatuses)
      : null;
    if (status !== null) return status;
    return manualUnread.has(ws.workspace_id) &&
      restorableReviewIdsRef.current.has(ws.workspace_id)
      ? "review"
      : null;
  };

  const rankedWorkspaces = orderInboxWorkspaces(presentedWorkspaces, inboxOrder);
  const allPinnedCards = rankedWorkspaces.filter((ws) => ws.pinned_at != null);
  const pinnedCards = allPinnedCards.filter(matchesFilter);

  const allActiveCards = rankedWorkspaces.filter(
      (ws) =>
        ws.pinned_at == null &&
        !settledIds.has(ws.workspace_id) &&
        !snoozedIds.has(ws.workspace_id),
    );
  const unfoldedActiveCards = allActiveCards.filter(matchesFilter);

  const childNeedsUser = (ws: WorkspaceSnapshot) =>
    statusOf(ws) === "permission" || (questionCounts[ws.workspace_id] ?? 0) > 0;
  const hostIds = new Set(
    [...pinnedCards, ...unfoldedActiveCards].map((ws) => ws.workspace_id),
  );
  const foldedIds = new Set<string>();
  for (const ws of unfoldedActiveCards) {
    const parentId = ws.parent_workspace_id;
    if (
      parentId &&
      hostIds.has(parentId) &&
      ws.workspace_id !== activeWorkspaceId &&
      !childNeedsUser(ws)
    ) {
      foldedIds.add(ws.workspace_id);
    }
  }
  const foldHostOf = (ws: WorkspaceSnapshot): string | null => {
    let id = ws.parent_workspace_id ?? null;
    const seen = new Set<string>();
    while (id && foldedIds.has(id) && !seen.has(id)) {
      seen.add(id);
      id = workspaceById.get(id)?.parent_workspace_id ?? null;
    }
    return id && hostIds.has(id) && !foldedIds.has(id) ? id : null;
  };
  // Escalated children stay in their parent's list too, so the chip's count
  // never changes just because one of them asked for something.
  const delegatedByHost = new Map<string, WorkspaceSnapshot[]>();
  for (const ws of unfoldedActiveCards) {
    if (!ws.parent_workspace_id || !hostIds.has(ws.parent_workspace_id)) continue;
    const host = foldHostOf(ws);
    if (!host) continue;
    const list = delegatedByHost.get(host);
    if (list) list.push(ws);
    else delegatedByHost.set(host, [ws]);
  }
  const delegatedOf = (hostId: string): readonly DelegatedChild[] | undefined => {
    const children = delegatedByHost.get(hostId);
    if (!children) {
      delegatedIntern.current.delete(hostId);
      return undefined;
    }
    const list = children.map((ws) => ({
      id: ws.workspace_id,
      title: ws.title,
      status: statusOf(ws),
      needsUser: childNeedsUser(ws),
    }));
    const sig = list
      .map((c) => `${c.id}\u0000${c.title}\u0000${c.status}\u0000${c.needsUser}`)
      .join("\u0001");
    const cached = delegatedIntern.current.get(hostId);
    if (cached?.sig === sig) return cached.list;
    delegatedIntern.current.set(hostId, { sig, list });
    return list;
  };
  const activeCards = unfoldedActiveCards.filter(
    (ws) => !foldedIds.has(ws.workspace_id),
  );

  const isUnread = (ws: WorkspaceSnapshot) =>
    ws.workspace_id !== activeWorkspaceId &&
    isWorkspaceUnread(
      ws.last_active_at,
      ws.last_visited_at,
      manualUnread.has(ws.workspace_id),
    );
  const wouldWrap = (ws: WorkspaceSnapshot) => {
    const prs = workspacePrs(ws);
    return isWrappingUp(prSetSummary(prs).state, statusOf(ws), isUnread(ws),
      prsDescribeThisCheckout(prs, ws.git_branch));
  };
  const wrappingIds = new Set(presentedWorkspaces.filter(wouldWrap).map((ws) => ws.workspace_id));

  const topTier: WorkspaceSnapshot[] = [];
  const wrappingUpTier: WorkspaceSnapshot[] = [];
  for (const ws of activeCards) {
    const tier = wrappingIds.has(ws.workspace_id) ? wrappingUpTier : topTier;
    tier.push(ws);
  }
  const storedIndexes = new Map(allWorkspaces.map((ws, index) => [ws.workspace_id, index]));
  wrappingUpTier.sort((a, b) => (storedIndexes.get(b.workspace_id) ?? 0) - (storedIndexes.get(a.workspace_id) ?? 0));
  const wrappingPreview = wrappingPreviewId ? workspaceById.get(wrappingPreviewId) : undefined;
  const previewWrappingUp = wrappingPreview
    ? [...wrappingUpTier, wrappingPreview].sort((a, b) => (storedIndexes.get(b.workspace_id) ?? 0) - (storedIndexes.get(a.workspace_id) ?? 0))
    : null;
  const visibleWrappingUp = wrappingUpCollapsed
    ? wrappingUpTier.filter((ws) => ws.workspace_id === activeWorkspaceId)
    : wrappingUpTier;
  const orderedActiveCards = [
    ...pinnedCards,
    ...topTier,
    ...visibleWrappingUp,
  ];

  let maxProviderMarks = 0;
  let anyRunIndicator = false;
  for (const ws of orderedActiveCards) {
    const marks = getWorkspaceProviders(ws.surfaces).length;
    if (marks > maxProviderMarks) maxProviderMarks = marks;
    if (runningPortByWorkspace.has(ws.workspace_id)) anyRunIndicator = true;
  }
  const metaClusterMinWidth = metaClusterWidth(maxProviderMarks, anyRunIndicator);

  const snoozedRows = snoozed
    .map((entry) => ({ entry, workspace: workspaceById.get(entry.id) }))
    .filter(
      (r): r is { entry: (typeof snoozed)[number]; workspace: WorkspaceSnapshot } =>
        r.workspace !== undefined &&
          r.workspace.pinned_at == null &&
          matchesFilter(r.workspace),
    )
    .sort((a, b) => a.entry.until - b.entry.until);

  const settledRows = settled
    .map((entry) => ({ entry, workspace: workspaceById.get(entry.id) }))
    .filter(
      (r): r is { entry: (typeof settled)[number]; workspace: WorkspaceSnapshot } =>
        r.workspace !== undefined &&
          r.workspace.pinned_at == null &&
          matchesFilter(r.workspace),
    )
    .sort(
      (a, b) =>
        resolveSettledTimestamp(b.entry) - resolveSettledTimestamp(a.entry),
    );

  const forcedVisibleId = activeWorkspaceId;

  const visibleSnoozed = snoozeCollapsed
    ? snoozedRows.filter((r) => r.workspace.workspace_id === forcedVisibleId)
    : snoozedRows;

  const settledHead = settledRows.slice(0, settledVisibleCount);
  const forcedSettledIndex = settledRows.findIndex(
    (r) => r.workspace.workspace_id === forcedVisibleId,
  );
  const pagedSettled =
    forcedSettledIndex >= settledVisibleCount
      ?
        [...settledHead, settledRows[forcedSettledIndex]]
      : settledHead;
  const visibleSettled = settledCollapsed
    ? settledRows.filter((r) => r.workspace.workspace_id === forcedVisibleId)
    : pagedSettled;
  const settledHidden = settledRows.length - visibleSettled.length;

  const filteredPending = filter
    ? pendingWorkspaces.filter((pw) => pw.projectPath === filter)
    : pendingWorkspaces;

  const filterName = filter
    ? projectGroups.find((g) => g.projectPath === filter)?.projectName ?? null
    : null;
  const visibleRemote = remoteWorkspaces.filter(
    (r) => !filter || r.repo.name === filterName,
  );
  const remoteJump = remoteJumpId
    ? remoteWorkspaces.find((r) => r.workspace.workspace_id === remoteJumpId)
    : undefined;

  const hasContentBelowPinned =
    topTier.length > 0 ||
    visibleRemote.length > 0 ||
    visibleCreating.length > 0 ||
    filteredPending.length > 0 ||
    wrappingUpTier.length > 0 ||
    snoozedRows.length > 0 ||
    settledRows.length > 0;

  const activeCardIds = orderedActiveCards.map((ws) => ws.workspace_id);
  const renderedIds = [
    ...activeCardIds,
    ...visibleSnoozed.map((r) => r.workspace.workspace_id),
    ...visibleSettled.map((r) => r.workspace.workspace_id),
  ];

  const [bulkSnoozePresets, setBulkSnoozePresets] = useState<SnoozePreset[]>(
    [],
  );

  const latest = useRef({
    workspaceById,
    activeWorkspaceId,
    activeCardIds,
    renderedIds,
    selectionAnchor,
  });
  useEffect(() => {
    latest.current = {
      workspaceById,
      activeWorkspaceId,
      activeCardIds,
      renderedIds,
      selectionAnchor,
    };
  });

  const navigateAfterPark = useCallback((parkedIds: readonly string[]) => {
    const next = nextWorkspaceAfterPark(
      parkedIds,
      latest.current.activeWorkspaceId,
      latest.current.activeCardIds,
    );
    if (next) activateFromSidebar(next);
  }, []);

  const handleSettle = useCallback((workspaceId: string) => {
    const workEndedAt =
      latest.current.workspaceById.get(workspaceId)?.last_active_at ?? undefined;
    setLeavingId(workspaceId);
    pendingSettleRef.current = { id: workspaceId, workEndedAt };
    navigateAfterPark([workspaceId]);
    timeoutsRef.current.push(
      window.setTimeout(() => {
        pendingSettleRef.current = null;
        useSidebarInboxStore.getState().settle(workspaceId, workEndedAt);
        setLeavingId(null);
        markRowIn(setJustSettledId, workspaceId);
      }, SETTLE_ANIM_MS),
    );
  }, [navigateAfterPark]);

  const handleUnsettle = useCallback((workspaceId: string) => {
    useSidebarInboxStore.getState().unsettle(workspaceId, "user");
    markRowIn(setJustUnsettledId, workspaceId);
  }, []);

  const handleSnooze = useCallback(
    (workspaceId: string, until: number) => {
      navigateAfterPark([workspaceId]);
      useSidebarInboxStore.getState().snooze(workspaceId, until);
    },
    [navigateAfterPark],
  );

  const handleUnpin = useCallback((workspaceId: string) => {
    void useSidebarInboxStore.getState().setPinned(workspaceId, false).catch((err) => {
      toast.error("Unpin failed", {
        description: err instanceof Error ? err.message : String(err),
      });
    });
  }, []);

  const handlePin = useCallback((workspaceId: string) => {
    void useSidebarInboxStore.getState().setPinned(workspaceId, true).catch((err) => {
      toast.error("Pin failed", {
        description: err instanceof Error ? err.message : String(err),
      });
    });
  }, []);

  const handleWake = useCallback((workspaceId: string) => {
    useSidebarInboxStore.getState().unsnooze(workspaceId, "user");
    markRowIn(setJustUnsettledId, workspaceId);
  }, []);

  const announceWake = (workspaceId: string, wasPinned: boolean) => {
    markRowIn(setJustUnsettledId, workspaceId);
    if (wasPinned) return;
    setWokeIds((prev) => {
      if (prev.has(workspaceId)) return prev;
      const next = new Set(prev);
      next.add(workspaceId);
      return next;
    });
  };

  const handleSelect = useCallback((workspaceId: string, mode: SelectMode) => {
    if (mode === "single") {
      setSelectedIds(new Set());
      setSelectionAnchor(workspaceId);
      return;
    }
    if (mode === "toggle") {
      setSelectedIds((prev) => {
        const next = new Set(prev);
        if (next.has(workspaceId)) next.delete(workspaceId);
        else next.add(workspaceId);
        return next;
      });
      setSelectionAnchor(workspaceId);
      return;
    }
    const { renderedIds, selectionAnchor } = latest.current;
    setSelectedIds(
      new Set(selectRange(renderedIds, selectionAnchor ?? workspaceId, workspaceId)),
    );
  }, []);

  const handleMarkUnread = useCallback((workspaceId: string) => {
    setManualUnread((prev) => {
      const next = new Set(prev);
      next.add(workspaceId);
      return next;
    });
  }, []);

  const selection = renderedIds.filter((id) => selectedIds.has(id));
  const parkableSelection = selection.filter(
    (id) => workspaceById.get(id)?.pinned_at == null,
  );
  const canBulkSnooze =
    parkableSelection.length > 0 &&
    parkableSelection.every((id) => {
      const ws = workspaceById.get(id);
      return ws !== undefined && isSnoozeable(statusOf(ws));
    });
  const canBulkSettle = canBulkSnooze;

  const closeBulkMenu = () => setBulkMenuAt(null);

  const handleBulkSettle = () => {
    if (!canBulkSettle) return;
    const store = useSidebarInboxStore.getState();
    navigateAfterPark(parkableSelection);
    for (const id of parkableSelection) {
      store.settle(id, workspaceById.get(id)?.last_active_at ?? undefined);
    }
    setSelectedIds(new Set());
    closeBulkMenu();
  };

  const handleBulkSnooze = (until: number) => {
    const store = useSidebarInboxStore.getState();
    navigateAfterPark(parkableSelection);
    for (const id of parkableSelection) store.snooze(id, until);
    setSelectedIds(new Set());
    closeBulkMenu();
  };

  const handleListContextMenuCapture = (e: React.MouseEvent) => {
    if (selection.length < 2) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest?.("[data-delegated-row]")) return;
    const row = target?.closest?.(
      "[data-inbox-card],[data-snoozed-row],[data-settled-row]",
    );
    const id =
      row?.getAttribute("data-inbox-card") ??
      row?.getAttribute("data-snoozed-row") ??
      row?.getAttribute("data-settled-row");
    if (!id || !selectedIds.has(id)) return;
    e.preventDefault();
    e.stopPropagation();
    setBulkMenuAt({ x: e.clientX, y: e.clientY });
  };

  useEffect(
    () =>
      subscribeInboxLifecycle((event) => {
        if (event.kind === "auto-settled") {
          markRowIn(setJustSettledId, event.workspaceId);
        } else if (event.kind === "resurfaced") {
          markRowIn(setJustUnsettledId, event.workspaceId);
        } else {
          announceWake(event.workspaceId, event.wasPinned);
        }
      }),
    [],
  );

  const activeCardIdsKey = activeCardIds.join(" ");
  useEffect(() => {
    setJumpTargets(activeCardIdsKey ? activeCardIdsKey.split(" ") : []);
  }, [activeCardIdsKey]);
  useEffect(() => () => setJumpTargets([]), []);
  const jumpHintsVisible = useJumpHintsVisible();

  const projectCounts = useMemo(
    () => computeProjectCounts(projectGroups, settledIds, snoozedIds),
    [projectGroups, settledIds, snoozedIds],
  );

  useEffect(() => {
    if (!appStateLoaded || filter === null) return;
    if (projectGroups.some((g) => g.projectPath === filter)) return;
    setFilter(null);
  }, [appStateLoaded, filter, projectGroups, setFilter]);

  const activeWs = activeWorkspaceId ? workspaceById.get(activeWorkspaceId) : undefined;
  const activeSection = !activeWs
    ? null
    : activeWs.pinned_at != null
      ? "pinned"
      : settledIds.has(activeWorkspaceId)
        ? "settled"
        : snoozedIds.has(activeWorkspaceId)
          ? "snoozed"
          : wrappingIds.has(activeWorkspaceId)
            ? "wrapping"
            : "active";
  const placedRef = useRef<{ id: string; section: string | null } | null>(null);
  const followUntilRef = useRef(0);
  useEffect(() => {
    const prev = placedRef.current;
    placedRef.current = { id: activeWorkspaceId, section: activeSection };
    if (!prev || prev.id !== activeWorkspaceId || prev.section === activeSection) return;
    if (activeSection === null) return;
    followUntilRef.current = performance.now() + ACTIVE_FOLLOW_MS;
    const frame = requestAnimationFrame(() => {
      const reduceMotion =
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      activeRowIn(inboxRef.current, activeWorkspaceId)?.scrollIntoView?.({
        block: "nearest",
        behavior: reduceMotion ? "auto" : "smooth",
      });
    });
    return () => cancelAnimationFrame(frame);
  }, [activeWorkspaceId, activeSection]);
  useEffect(() => {
    const inbox = inboxRef.current;
    const scroller = inbox?.closest<HTMLElement>('[data-sidebar="content"]');
    if (!inbox || !scroller || !activeWorkspaceId || typeof ResizeObserver === "undefined") return;
    const header = inbox.querySelector("[data-sidebar-sticky-header]");
    let row: HTMLElement | null = null;
    const inView = () => {
      if (!row || !inbox.contains(row)) row = activeRowIn(inbox, activeWorkspaceId);
      if (!row) return false;
      const rect = row.getBoundingClientRect();
      const top = header?.getBoundingClientRect().bottom ?? scroller.getBoundingClientRect().top;
      const foot = shelfTogglesRef.current;
      const bottom = foot?.getBoundingClientRect().top ?? scroller.getBoundingClientRect().bottom;
      return rect.top >= top - 1 && rect.bottom <= bottom + 1;
    };
    followUntilRef.current = performance.now() + ACTIVE_FOLLOW_MS;
    let wasInView = false;
    const track = () => {
      wasInView = inView();
    };
    const release = () => {
      followUntilRef.current = 0;
    };
    const observer = new ResizeObserver(() => {
      const following = performance.now() < followUntilRef.current;
      const visible = inView();
      if ((wasInView || following) && !visible && row) {
        row.scrollIntoView?.({ block: "nearest" });
        track();
      } else {
        wasInView = visible;
      }
    });
    observer.observe(inbox);
    scroller.addEventListener("scroll", track, { passive: true });
    scroller.addEventListener("wheel", release, { passive: true });
    scroller.addEventListener("touchstart", release, { passive: true });
    return () => {
      observer.disconnect();
      scroller.removeEventListener("scroll", track);
      scroller.removeEventListener("wheel", release);
      scroller.removeEventListener("touchstart", release);
    };
  }, [activeWorkspaceId]);

  useEffect(() => {
    if (!remoteJumpId) return;
    if (remoteJump && filter && remoteJump.repo.name !== filterName) {
      setFilter(null);
      return;
    }
    const cards = inboxRef.current?.querySelectorAll<HTMLElement>("[data-inbox-card]");
    const card = Array.from(cards ?? []).find((row) => row.dataset.inboxCard === remoteJumpId);
    if (card) {
      followUntilRef.current = 0;
      const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      card.focus({ preventScroll: true });
      card.scrollIntoView?.({ block: "nearest", behavior: reduceMotion ? "auto" : "smooth" });
    }
    setRemoteJumpId(null);
  }, [remoteJumpId, remoteJump, filter, filterName, setFilter, setRemoteJumpId]);

  const revealShelf = (label: string) => {
    requestAnimationFrame(() => {
      const reduceMotion =
        window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
      inboxRef.current
        ?.querySelector<HTMLElement>(`[data-shelf-section="${label}"]`)
        ?.scrollIntoView?.({ block: "nearest", behavior: reduceMotion ? "auto" : "smooth" });
    });
  };

  const renderCard = (ws: WorkspaceSnapshot, visualIndex: number, sortable = false) => {
    const repo = repoByWorkspace.get(ws.workspace_id);
    if (!repo) return null;
    const id = ws.workspace_id;
    const Card = sortable ? SortableInboxCard : SidebarInboxCard;
    return (
      <Card
        key={id}
        workspace={ws}
        repo={repo}
        isActive={id === activeWorkspaceId}
        status={statusOf(ws)}
        showGitStats={showGitStats}
        leaving={leavingId === id}
        justUnsettled={justUnsettledId === id}
        arrival={arrivalOf(id)}
        starting={startingDraftByWorkspace.has(id)}
        jumpHint={
          jumpHintsVisible && visualIndex < MAX_JUMP_HINTS
            ? visualIndex + 1
            : null
        }
        onSettle={handleSettle}
        onSnooze={handleSnooze}
        pinned={ws.pinned_at != null}
        onUnpin={handleUnpin}
        onPin={handlePin}
        runningPort={runningPortByWorkspace.get(id) ?? null}
        metaClusterMinWidth={metaClusterMinWidth}
        unread={isUnread(ws)}
        woke={wokeIds.has(id)}
        selected={selectedIds.has(id)}
        onSelect={handleSelect}
        onMarkUnread={handleMarkUnread}
        delegated={delegatedOf(id)}
        parentTitle={
          ws.parent_workspace_id
            ? workspaceById.get(ws.parent_workspace_id)?.title ?? null
            : null
        }
      />
    );
  };

  return (
    <div ref={inboxRef} className="flex flex-1 flex-col">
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

      <div className="flex flex-1 flex-col px-2 pt-3" onContextMenuCapture={handleListContextMenuCapture}>
        <SidebarDraftBlock
          catalog={sidebarDraftCatalog}
          filterPath={filter}
          frozenActive={frozenActiveDraftRow}
        />

        <EnvironmentApprovalRequests />

        {visibleDraftCount === 0 &&
          orderedActiveCards.length === 0 &&
          visibleRemote.length === 0 &&
          visibleCreating.length === 0 &&
          filteredPending.length === 0 && (
            <SidebarEmptyState filterName={filterName ?? null} />
          )}

        <InboxDragList
          pinned={pinnedCards.map((ws) => ws.workspace_id)}
          active={topTier.map((ws) => ws.workspace_id)}
          allPinned={allPinnedCards.map((ws) => ws.workspace_id)}
          allActive={allActiveCards.filter((ws) => !wrappingIds.has(ws.workspace_id)).map((ws) => ws.workspace_id)}
          allIds={allWorkspaces.map((ws) => ws.workspace_id)}
          wraps={wrappingIds} filter={filter} hasContentBelow={hasContentBelowPinned}
          activeLeading={visibleCreating.map(({ draft, project }) => <SidebarCreatingCard key={draft.draftId}
            draft={draft} projectName={project.name} projectPath={project.path} />)}
          renderCard={(id, index, sortable) => {
            const ws = workspaceById.get(id);
            return ws ? renderCard(ws, index, sortable) : null;
          }}
          onWrappingPreview={setWrappingPreviewId}
          onWrappingDrop={(id, keyboard) => {
            setWrappingUpCollapsed(false);
            if (keyboard) requestAnimationFrame(() => {
              inboxRef.current?.querySelector<HTMLElement>(`[data-inbox-card="${CSS.escape(id)}"]`)?.focus();
            });
          }}
        />

        {visibleRemote.map((r) => (
          <SidebarInboxCard
            key={r.workspace.workspace_id}
            workspace={r.workspace}
            repo={r.repo}
            isActive={false}
            status={r.status}
            showGitStats={showGitStats}
            leaving={false}
            justUnsettled={false}
            metaClusterMinWidth={metaClusterMinWidth}
            unread={false}
            woke={false}
            selected={false}
            onSettle={handleSettle}
            onSnooze={handleSnooze}
            onSelect={handleSelect}
            onMarkUnread={handleMarkUnread}
            machine={r.machine}
          />
        ))}

        {filteredPending.map((pw) => (
          <PendingWorkspaceRow key={pw.id} pending={pw} />
        ))}

        {(wrappingUpTier.length > 0 || wrappingPreview ||
          snoozedRows.length > 0 ||
          settledRows.length > 0) && (
          <>
          <div data-parked-shelves className="mt-auto flex flex-col">
            {(previewWrappingUp ?? visibleWrappingUp).length > 0 && (
              <section aria-label="Wrapping up" data-shelf-section="Wrapping up" data-wrapping-up-divider className="flex scroll-mb-12 flex-col">
                <ShelfLabel>Wrapping up</ShelfLabel>
                <PresenceList animate={rowMotion}>
                  {(previewWrappingUp ?? visibleWrappingUp).map((ws, index) => ws.workspace_id === wrappingPreviewId
                    ? <PresenceRow key={ws.workspace_id}><div data-inbox-wrapping-preview className="flex min-h-13.5 items-center justify-center rounded-control border border-dashed border-line-strong text-label text-muted-foreground">Unpin into Wrapping up</div></PresenceRow>
                    : <PresenceRow key={ws.workspace_id}>{renderCard(ws, pinnedCards.length + topTier.length + index)}</PresenceRow>)}
                </PresenceList>
              </section>
            )}

            {visibleSnoozed.length > 0 && (
              <section aria-label="Snoozed" data-shelf-section="Snoozed" className="flex scroll-mb-12 flex-col">
                <ShelfLabel>Snoozed</ShelfLabel>
                <PresenceList animate={rowMotion}>
                  {visibleSnoozed.map(({ entry, workspace }) => {
                    const repo = repoByWorkspace.get(workspace.workspace_id);
                    if (!repo) return null;
                    return (
                      <PresenceRow key={workspace.workspace_id}>
                        <SnoozeRow
                          workspace={workspace}
                          repo={repo}
                          isActive={workspace.workspace_id === activeWorkspaceId}
                          selected={selectedIds.has(workspace.workspace_id)}
                          status={statusOf(workspace)}
                          until={entry.until}
                          onWake={handleWake}
                          onSelect={handleSelect}
                          onMarkUnread={handleMarkUnread}
                        />
                      </PresenceRow>
                    );
                  })}
                </PresenceList>
              </section>
            )}

            {visibleSettled.length > 0 && (
              <section aria-label="Settled" data-shelf-section="Settled" className="flex scroll-mb-12 flex-col">
                <ShelfLabel>Settled</ShelfLabel>
                <PresenceList animate={rowMotion}>
                  {visibleSettled.map(({ entry, workspace }) => {
                    const repo = repoByWorkspace.get(workspace.workspace_id);
                    if (!repo) return null;
                    return (
                      <PresenceRow key={workspace.workspace_id}>
                        <SettledRow
                          workspace={workspace}
                          repo={repo}
                          isActive={workspace.workspace_id === activeWorkspaceId}
                          selected={selectedIds.has(workspace.workspace_id)}
                          status={statusOf(workspace)}
                          settledAt={resolveSettledTimestamp(entry)}
                          unread={isUnread(workspace)}
                          justSettled={justSettledId === workspace.workspace_id}
                          onUnsettle={handleUnsettle}
                          onSelect={handleSelect}
                          onMarkUnread={handleMarkUnread}
                        />
                      </PresenceRow>
                    );
                  })}
                </PresenceList>
                {!settledCollapsed &&
                  settledHidden > 0 &&
                  (() => {
                    const next = Math.min(SETTLED_PAGE_COUNT, settledHidden);
                    return (
                      <button
                        type="button"
                        data-settled-more
                        aria-label={`Show ${next} more settled workspaces (${settledHidden} hidden)`}
                        onClick={() =>
                          setSettledVisibleCount((c) => c + SETTLED_PAGE_COUNT)
                        }
                        className="flex h-7 w-full items-center rounded-sm px-2 text-left text-label text-subtle-foreground transition-colors duration-150 hover:bg-sel hover:text-foreground"
                      >
                        {`Show ${next} more (${settledHidden} hidden)`}
                      </button>
                    );
                  })()}
              </section>
            )}
          </div>

            <div
              ref={shelfTogglesRef}
              data-shelf-toggles
              data-sidebar-sticky-foot
              className={SHELF_TOGGLE_LINE}
            >
              {(wrappingUpTier.length > 0 || wrappingPreview) && (
                <ShelfToggle
                  label="Wrapping up"
                  count={previewWrappingUp?.length ?? wrappingUpTier.length}
                  open={!wrappingUpCollapsed || !!wrappingPreview}
                  onToggle={() => {
                    if (wrappingUpCollapsed) revealShelf("Wrapping up");
                    setWrappingUpCollapsed((c) => !c);
                  }}
                  marker="data-wrapping-up-toggle"
                />
              )}
              {snoozedRows.length > 0 && (
                <ShelfToggle
                  label="Snoozed"
                  count={snoozedRows.length}
                  open={!snoozeCollapsed}
                  onToggle={() => {
                    if (snoozeCollapsed) revealShelf("Snoozed");
                    setSnoozeCollapsed((c) => !c);
                  }}
                />
              )}
              {settledRows.length > 0 && (
                <ShelfToggle
                  label="Settled"
                  count={settledRows.length}
                  open={!settledCollapsed}
                  onToggle={() => {
                    if (settledCollapsed) revealShelf("Settled");
                    setSettledCollapsed((c) => !c);
                  }}
                />
              )}
            </div>
          </>
        )}
      </div>

      {bulkMenuAt !== null && (
        <DropdownMenu
          open
          onOpenChange={(open) => {
            if (!open) closeBulkMenu();
          }}
        >
          <DropdownMenuTrigger asChild>
            <span
              aria-hidden="true"
              data-bulk-anchor
              className="pointer-events-none fixed"
              style={{ left: bulkMenuAt.x, top: bulkMenuAt.y }}
            />
          </DropdownMenuTrigger>
          <DropdownMenuContent side="bottom" align="start">
            {!canBulkSettle && (
              <DropdownMenuItem disabled>
                {parkableSelection.length === 0
                  ? "Pinned workspaces must be unpinned first"
                  : "Selection includes working or blocked workspaces"}
              </DropdownMenuItem>
            )}
            {canBulkSettle && (
              <DropdownMenuItem onClick={handleBulkSettle}>
                {`Settle (${parkableSelection.length})`}
              </DropdownMenuItem>
            )}
            {canBulkSnooze && (
              <DropdownMenuSub
                onOpenChange={(open) => {
                  if (open) setBulkSnoozePresets(computeSnoozePresets(Date.now(), getTimeFormat()));
                }}
              >
                <DropdownMenuSubTrigger>
                  {`Snooze (${parkableSelection.length})`}
                </DropdownMenuSubTrigger>
                <DropdownMenuSubContent>
                  {bulkSnoozePresets.map((preset) => (
                    <DropdownMenuItem
                      key={preset.id}
                      onClick={() => handleBulkSnooze(preset.at)}
                      className="gap-4"
                    >
                      <span className="flex-1">{preset.label}</span>
                      <span className="shrink-0 text-label tabular-nums text-subtle-foreground">
                        {preset.whenLabel}
                      </span>
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuSubContent>
              </DropdownMenuSub>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      )}
    </div>
  );
}
