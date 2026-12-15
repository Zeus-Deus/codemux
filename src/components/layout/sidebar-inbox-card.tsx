import { AgentQuestionBadge } from "./agent-question-badge";
import { memo, useEffect, useId, useRef, useState } from "react";
import {
  AlarmClock,
  Check,
  ChevronRight,
  CircleDot,
  CornerDownRight,
  Pin,
  PinOff,
  Server,
  Terminal,
} from "lucide-react";
import { cn } from "@/lib/utils";
import { useCoarseClock } from "@/lib/use-coarse-clock";
import { ProjectTag } from "@/components/ui/project-tag";
import { Kbd } from "@/components/ui/kbd";
import {
  STATUS_VOCABULARY,
  StatusSymbol,
  type StatusKind,
} from "@/components/ui/status-indicator";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { IssueDetailPopover } from "@/components/github/issue-detail-popover";
import { WorkspaceInboxMenu } from "./workspace-inbox-menu";
import { WorkspaceHoverCard } from "./workspace-hover-card";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import {
  useSidebarDensityStore,
  formatElapsed,
  PERMISSION_BLOCKER_FALLBACK,
  permissionBlockerText,
} from "@/stores/sidebar-density-store";
import { useProjectAppearance } from "./use-project-appearance";
import {
  isContextMenuKey,
  isRowActivationKey,
  openContextMenuAt,
} from "./sidebar-row-activation";
import { getWorkspaceProviders } from "@/lib/pane-status";
import { computeSnoozePresets, type SnoozePreset } from "./sidebar-snooze";
import { getTimeFormat } from "@/stores/settings-store";
import { CardProgressSweep } from "./sidebar-creating-card";
import { useHosts } from "@/stores/hosts-store";
import type { ActivePaneStatus, WorkspaceSnapshot } from "@/tauri/types";
import type { HostView } from "@/tauri/commands";
import {
  RESTORE_ON_ROW_HOVER,
  RowDiff,
  RowLogos,
  RowPr,
  RowStatus,
  rowStatusKind,
} from "./sidebar-row-parts";

export interface DelegatedChild {
  id: string;
  title: string;
  status: ActivePaneStatus | null;
  needsUser: boolean;
}

export interface InboxRepo {
  name: string;
  path: string;
}

export const META_CLUSTER_MIN_WIDTH = 14;

export function workspaceDeviceName(
  hostId: number | null | undefined,
  hosts: readonly HostView[],
): string | null {
  if (hostId == null) return null;
  return hosts.find((h) => h.id === hostId)?.name ?? "Another device";
}

const PROVIDER_LOGO_WIDTH = 14;
const PROVIDER_LOGO_STEP = 13;
const RUN_INDICATOR_WIDTH = 12;
const META_CLUSTER_GAP = 6;

export function metaClusterWidth(
  maxProviderMarks: number,
  anyRunIndicator: boolean,
): number {
  const marks = Math.max(0, maxProviderMarks);
  const width =
    (marks > 0 ? PROVIDER_LOGO_WIDTH + (marks - 1) * PROVIDER_LOGO_STEP : 0) +
    (anyRunIndicator
      ? RUN_INDICATOR_WIDTH + (marks > 0 ? META_CLUSTER_GAP : 0)
      : 0);
  return Math.max(META_CLUSTER_MIN_WIDTH, width);
}

interface Props {
  workspace: WorkspaceSnapshot;
  repo: InboxRepo;
  isActive: boolean;
  status: ActivePaneStatus | null;
  showGitStats: boolean;
  leaving: boolean;
  justUnsettled: boolean;
  arrival?: "grow" | "handoff" | null;
  starting?: boolean;
  jumpHint?: number | null;
  onSettle: (workspaceId: string) => void;
  onSnooze: (workspaceId: string, until: number) => void;
  pinned?: boolean;
  onUnpin?: (workspaceId: string) => void;
  onPin?: (workspaceId: string) => void;
  runningPort?: number | null;
  metaClusterMinWidth?: number;
  unread: boolean;
  woke: boolean;
  selected: boolean;
  onSelect: (workspaceId: string, mode: "single" | "toggle" | "range") => void;
  onMarkUnread: (workspaceId: string) => void;
  parentTitle?: string | null;
  delegated?: readonly DelegatedChild[];
  machine?: { name: string; live: boolean } | null;
}

export function InboxElapsed({ since }: { since: number }) {
  return formatElapsed(useCoarseClock(true) - since);
}

function RowTime({ id, status, actionsPinned, remote }: {
  id: string;
  status: ActivePaneStatus | null;
  actionsPinned: boolean;
  remote: boolean;
}) {
  const since = useSidebarDensityStore((s) => {
    if (status === null) return s.settledAt[id];
    const mark = s.statusSince[id];
    return status !== "review" && mark?.status === status ? mark.at : undefined;
  });
  if (since == null) return null;
  return (
    <span
      data-row-time
      aria-hidden={status === "working" || undefined}
      className={cn(
        "shrink-0 text-caption tabular-nums text-subtle-foreground",
        !remote && (actionsPinned ? "hidden" : "group-hover/card:hidden group-focus-within/card:hidden"),
      )}
    >
      <InboxElapsed since={since} />
    </span>
  );
}

function ParentLink({
  parentWorkspaceId,
  parentTitle,
}: {
  parentWorkspaceId: string;
  parentTitle: string;
}) {
  const open = (e: React.SyntheticEvent) => {
    e.stopPropagation();
    activateWorkspaceInteraction(parentWorkspaceId).catch(console.error);
  };
  return (
    <span
      data-parent-link={parentWorkspaceId}
      className="flex min-w-0 items-center gap-1 text-subtle-foreground"
    >
      <CornerDownRight aria-hidden className="size-3 shrink-0" />
      <span className="shrink-0">from</span>
      <button
        type="button"
        onClick={open}
        onKeyDown={(e) => {
          if (e.key === "Enter" || e.key === " ") e.stopPropagation();
        }}
        aria-label={`Open parent workspace ${parentTitle}`}
        className="min-w-0 truncate rounded-sm text-muted-foreground underline decoration-line-strong underline-offset-2 transition-colors duration-150 hover:text-foreground hover:decoration-current"
      >
        {parentTitle}
      </button>
    </span>
  );
}

function delegatedKind(c: DelegatedChild): StatusKind {
  if (c.needsUser) return "needs-you";
  return rowStatusKind(c.status);
}

function DelegatedChip({
  items,
  expanded,
  listId,
  onToggle,
}: {
  items: readonly DelegatedChild[];
  expanded: boolean;
  listId: string;
  onToggle: () => void;
}) {
  const needs = items.filter((c) => c.needsUser).length;
  const done = items.filter((c) => c.status === "review").length;
  const detail = needs > 0 ? `${needs} needs you` : done > 0 ? `${done} done` : null;
  return (
    <button
      type="button"
      data-delegated-chip
      aria-expanded={expanded}
      aria-controls={listId}
      onClick={(e) => {
        e.stopPropagation();
        onToggle();
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter" || e.key === " ") e.stopPropagation();
      }}
      className={cn(
        "flex min-w-0 shrink items-center gap-0.5 rounded-sm transition-colors duration-150 hover:text-foreground",
        needs > 0 ? "font-medium text-needs-you" : "text-subtle-foreground",
      )}
    >
      <span className="truncate">
        {items.length} delegated{detail && ` · ${detail}`}
      </span>
      <ChevronRight
        aria-hidden
        className={cn(
          "size-3 shrink-0 transition-transform duration-150",
          expanded && "rotate-90",
        )}
      />
    </button>
  );
}

function DelegatedList({
  id,
  items,
  onOpen,
}: {
  id: string;
  items: readonly DelegatedChild[];
  onOpen: (workspaceId: string) => void;
}) {
  return (
    <ul
      id={id}
      data-delegated-list
      aria-label="Delegated workspaces"
      className="mt-1 flex flex-col"
    >
      {items.map((c) => {
        const kind = delegatedKind(c);
        const definition = STATUS_VOCABULARY[kind];
        return (
          <li key={c.id}>
            <button
              type="button"
              data-delegated-row={c.id}
              onClick={(e) => {
                e.stopPropagation();
                onOpen(c.id);
              }}
              onContextMenu={(e) => {
                e.preventDefault();
                e.stopPropagation();
              }}
              className="flex h-7 w-full min-w-0 items-center gap-2 rounded-sm px-1.5 text-left text-label text-muted-foreground transition-colors duration-150 hover:bg-sel hover:text-foreground"
            >
              <StatusSymbol status={kind} size="sm" labelled={false} />
              <span className="min-w-0 flex-1 truncate">{c.title}</span>
              {(c.status || c.needsUser) && (
                <span className={cn("shrink-0", definition.tone, definition.weight)}>
                  {definition.word}
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}

export const SidebarInboxCard = memo(function SidebarInboxCard({
  workspace,
  repo,
  isActive,
  status,
  showGitStats,
  leaving,
  justUnsettled,
  arrival = null,
  starting = false,
  jumpHint,
  onSettle,
  onSnooze,
  pinned = false,
  onUnpin,
  onPin,
  runningPort = null,
  metaClusterMinWidth = META_CLUSTER_MIN_WIDTH,
  unread,
  woke,
  selected,
  onSelect,
  onMarkUnread,
  parentTitle = null,
  delegated,
  machine = null,
}: Props) {
  const appearance = useProjectAppearance(repo.path);
  const hosts = useHosts();
  const cardRef = useRef<HTMLDivElement>(null);
  const painted = useRef(false);
  useEffect(() => {
    const firstPaint = !painted.current;
    painted.current = true;
    if (!isActive) return;
    const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
    cardRef.current?.scrollIntoView?.({
      block: "nearest",
      behavior: firstPaint || reduceMotion ? "auto" : "smooth",
    });
  }, [isActive]);

  const observeStatus = useSidebarDensityStore((s) => s.observeStatus);
  useEffect(() => {
    if (machine?.live !== false) observeStatus(workspace.workspace_id, status);
  }, [observeStatus, workspace.workspace_id, status, machine?.live]);

  // Radix portals the open Snooze menu out of this card, so once it opens the
  // pointer is no longer over the card and focus no longer sits inside it —
  // the CSS-only hover/focus swap below would hide the trigger mid-interaction
  // and Radix would close the menu it is anchored to. Tracking the open state
  // lets us pin the action cluster on for exactly as long as the menu lives.
  const [snoozeMenuOpen, setSnoozeMenuOpen] = useState(false);
  const [delegatedOpen, setDelegatedOpen] = useState(false);
  const delegatedListId = useId();
  const showDelegatedList = delegatedOpen && delegated !== undefined;

  const [snoozePresets, setSnoozePresets] = useState<SnoozePreset[]>([]);
  const handleSnoozeMenuOpenChange = (open: boolean) => {
    if (open) setSnoozePresets(computeSnoozePresets(Date.now(), getTimeFormat()));
    setSnoozeMenuOpen(open);
  };

  const handleActivate = () => {
    if (machine) return;
    activateWorkspaceInteraction(workspace.workspace_id).catch(console.error);
  };

  const selectAndActivate = () => {
    onSelect(workspace.workspace_id, "single");
    handleActivate();
  };

  const handleClick = (e: React.MouseEvent) => {
    if (machine) return;
    const mode =
      e.metaKey || e.ctrlKey ? "toggle" : e.shiftKey ? "range" : null;
    if (mode) {
      e.preventDefault();
      e.stopPropagation();
      onSelect(workspace.workspace_id, mode);
      return;
    }
    selectAndActivate();
  };

  const machineLabel = machine
    ? machine.live
      ? machine.name
      : `${machine.name} (offline)`
    : null;
  const deviceName = machine?.name ?? workspaceDeviceName(workspace.host_id, hosts);
  const deviceLabel = machineLabel ?? deviceName;

  const isNeeds = status === "permission";
  const blockerText = isNeeds ? permissionBlockerText(workspace) : null;
  const isDone = status === "review";

  const receded =
    !isActive &&
    !selected &&
    !unread &&
    !woke &&
    (status === "working" || status === "monitoring" || status === null);

  const canSettle =
    !machine && !pinned && status !== "working" && status !== "permission";

  const canSnooze = canSettle;

  const displayTitle =
    status !== null && workspace.linked_issue
      ? workspace.linked_issue.title
      : workspace.title;

  const hasStats =
    isDone &&
    showGitStats &&
    (workspace.git_additions > 0 || workspace.git_deletions > 0);

  const providers = getWorkspaceProviders(workspace.surfaces);

  // With the Snooze menu open the swap can no longer be driven by hover/focus
  // (both have left the card for the portal), so it is driven by state
  // instead — the actions stay up and the time stays down until the menu
  // closes and Radix returns focus to the trigger inside the card.
  const actionsPinned = snoozeMenuOpen;
  const visuallyReceded = receded && !actionsPinned;
  const restoreOnHover = RESTORE_ON_ROW_HOVER;

  const showStarting = starting && status === null;

  const actionIconClass = cn(
    "relative flex size-5 shrink-0 items-center justify-center rounded-sm border-none bg-transparent p-0",
    "text-subtle-foreground transition-colors duration-150 hover:text-foreground",
  );

  const statusReadout = <RowStatus status={status} starting={starting} />;

  const detail = (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {isNeeds && blockerText && blockerText !== PERMISSION_BLOCKER_FALLBACK && (
        <span className="min-w-0 truncate text-muted-foreground">{blockerText}</span>
      )}
      {delegated && (
        <DelegatedChip
          items={delegated}
          expanded={showDelegatedList}
          listId={delegatedListId}
          onToggle={() => setDelegatedOpen((open) => !open)}
        />
      )}
      {parentTitle && workspace.parent_workspace_id && (
        <ParentLink
          parentWorkspaceId={workspace.parent_workspace_id}
          parentTitle={parentTitle}
        />
      )}
    </span>
  );

  const card = (
      <div
        data-inbox-card-motion
        className={cn(
          "overflow-hidden transition-[max-height,opacity] duration-250 ease-out",
          "[content-visibility:auto] [contain-intrinsic-size:auto_54px]",
          leaving
            ? "max-h-0 opacity-0"
            :
              showDelegatedList
              ? "max-h-none opacity-100"
              : "max-h-40 opacity-100",
          justUnsettled && "rise-in",
          arrival === "grow" && "card-in",
          arrival === "handoff" && "rise-in",
        )}
      >
        <div>
        <WorkspaceHoverCard
          workspace={workspace}
          repo={repo}
          status={status}
          deviceName={machineLabel ?? undefined}
        >
            <div
              role="button"
              tabIndex={0}
              aria-description="Shift+F10 for actions"
              data-inbox-card={workspace.workspace_id}
              data-receded={visuallyReceded || undefined}
              ref={cardRef}
              aria-current={isActive ? "page" : undefined}
              data-selected={selected || undefined}
              data-unread={unread || undefined}
              onClick={handleClick}
              onKeyDown={(e) => {
                if (e.target === e.currentTarget && isContextMenuKey(e)) {
                  e.preventDefault();
                  openContextMenuAt(e.currentTarget);
                  return;
                }
                if (!isRowActivationKey(e)) return;
                if (e.key === " ") e.preventDefault();
                selectAndActivate();
              }}
              className={cn(
                "group/card relative flex cursor-pointer flex-col gap-0.75 rounded-control p-2",
                "select-none transition-[background-color,box-shadow] duration-150",
                isActive ? "bg-sel" : "hover:bg-sel",
                selected && "bg-sel ring-1 ring-inset ring-line-strong",
              )}
            >
              {showStarting && <CardProgressSweep />}

              <div className="flex h-5 min-w-0 items-center gap-2">
                {unread && <span className="sr-only">Unread: </span>}
                <span
                  className={cn(
                    "min-w-0 truncate text-body-sm transition-colors duration-150",
                    visuallyReceded
                      ? "font-normal text-subtle-foreground group-hover/card:text-foreground group-focus-within/card:text-foreground"
                      : "font-semibold text-foreground",
                  )}
                >
                  {displayTitle}
                </span>
                {pinned && (
                  <Pin
                    role="img"
                    aria-label="Pinned workspace"
                    className={cn(
                      "size-3 shrink-0 text-subtle-foreground",
                      !machine &&
                        (actionsPinned
                          ? "hidden"
                          : "group-hover/card:hidden group-focus-within/card:hidden"),
                    )}
                  />
                )}
                <span className="flex-1" />
                <RowTime
                  id={workspace.workspace_id}
                  status={status}
                  actionsPinned={actionsPinned}
                  remote={!!machine}
                />
                {!machine && (
                <span
                  data-row-actions
                  className={cn(
                    "row-in -my-1 shrink-0 items-center gap-0.5",
                    actionsPinned
                      ? "flex"
                      : "hidden group-hover/card:flex group-focus-within/card:flex",
                  )}
                >
                  <Tooltip>
                    <TooltipTrigger asChild>
                      <button
                        type="button"
                        tabIndex={-1}
                        onClick={(e) => {
                          e.stopPropagation();
                          if (pinned) onUnpin?.(workspace.workspace_id);
                          else onPin?.(workspace.workspace_id);
                        }}
                        aria-label={
                          pinned
                            ? `Unpin "${workspace.title}"`
                            : `Pin "${workspace.title}" to top`
                        }
                        className={actionIconClass}
                      >
                        {pinned ? (
                          <PinOff className="size-3.5" />
                        ) : (
                          <Pin className="size-3.5" />
                        )}
                      </button>
                    </TooltipTrigger>
                    <TooltipContent side="top">
                      {pinned ? "Unpin" : "Pin to top"}
                    </TooltipContent>
                  </Tooltip>
                {canSnooze && (
                  <DropdownMenu
                    open={snoozeMenuOpen}
                    onOpenChange={handleSnoozeMenuOpenChange}
                  >
                    <Tooltip>
                      <DropdownMenuTrigger asChild>
                        <TooltipTrigger asChild>
                          <button
                            type="button"
                            tabIndex={-1}
                            onClick={(e) => e.stopPropagation()}
                            aria-label={`Snooze "${workspace.title}"`}
                            className={actionIconClass}
                          >
                            <AlarmClock className="size-3.5" />
                          </button>
                        </TooltipTrigger>
                      </DropdownMenuTrigger>
                      <TooltipContent side="top">Snooze</TooltipContent>
                    </Tooltip>
                    {/* Radix portals this into document.body, but React events
                        still bubble along the *component* tree — without these
                        stoppers every preset click and every Enter inside the
                        menu would also hit the row's activate handlers and
                        navigate away while snoozing. */}
                    <DropdownMenuContent
                      align="end"
                      className="w-auto min-w-[200px]"
                      onClick={(e) => e.stopPropagation()}
                      onKeyDown={(e) => e.stopPropagation()}
                    >
                      {snoozePresets.map((preset) => (
                        <DropdownMenuItem
                          key={preset.id}
                          className="gap-4"
                          onSelect={() =>
                            onSnooze(workspace.workspace_id, preset.at)
                          }
                        >
                          <span className="flex-1">{preset.label}</span>
                          <span className="shrink-0 text-label tabular-nums text-subtle-foreground">
                            {preset.whenLabel}
                          </span>
                        </DropdownMenuItem>
                      ))}
                    </DropdownMenuContent>
                  </DropdownMenu>
                )}
                  {canSettle && (
                    <Tooltip>
                      <TooltipTrigger asChild>
                        <button
                          type="button"
                          tabIndex={-1}
                          onClick={(e) => {
                            e.stopPropagation();
                            onSettle(workspace.workspace_id);
                          }}
                          aria-label={`Settle "${workspace.title}"`}
                          className={actionIconClass}
                        >
                          <Check className="size-3.5" />
                        </button>
                      </TooltipTrigger>
                      <TooltipContent side="top">Settle</TooltipContent>
                    </Tooltip>
                  )}
                </span>
                )}
                {jumpHint != null && (
                  <Kbd
                    aria-hidden="true"
                    data-row-jump-hint
                    className="h-4 text-muted-foreground tabular-nums animate-in fade-in-0 duration-100 motion-reduce:animate-none"
                  >
                    {jumpHint}
                  </Kbd>
                )}
              </div>

              <div
                data-meta-line
                className="flex h-4.5 min-w-0 items-center gap-1.5 text-label"
              >
                {statusReadout}
                <ProjectTag
                  name={repo.name}
                  color={appearance.customColor}
                  className={cn(
                    "transition-opacity duration-150",
                    visuallyReceded && cn("opacity-60", restoreOnHover),
                  )}
                />
                {detail}
                <AgentQuestionBadge workspaceId={workspace.workspace_id} />
                {woke && (
                  <span
                    role="img"
                    aria-label={`"${workspace.title}" woke from snooze`}
                    title="Returned from snooze"
                    className="flex shrink-0 items-center gap-1 text-caption font-medium text-muted-foreground"
                  >
                    <AlarmClock aria-hidden className="size-3" />
                    Woke
                  </span>
                )}
                {deviceName && (
                  <span
                    role="img"
                    aria-label={`Runs on ${deviceLabel}`}
                    title={`Runs on ${deviceLabel}`}
                    className="flex h-4 min-w-3 max-w-20 shrink flex-wrap content-start items-center justify-end gap-x-1 overflow-hidden text-caption text-muted-foreground"
                  >
                    <Server aria-hidden className="my-0.5 size-3 shrink-0" />
                    <span className="min-w-0 max-w-max shrink grow basis-7 truncate leading-4">
                      {deviceName}
                    </span>
                  </span>
                )}
                {workspace.linked_issue &&
                  (machine ? (
                    <span
                      data-linked-issue-summary
                      title={`#${workspace.linked_issue.number} ${workspace.linked_issue.title}`}
                      className="flex shrink-0 items-center gap-0.5 font-mono text-caption tabular-nums text-subtle-foreground"
                    >
                      <CircleDot aria-hidden className="size-3" />
                      #{workspace.linked_issue.number}
                    </span>
                  ) : (
                    <IssueDetailPopover
                      providerKind={workspace.provider_kind}
                      workspaceId={workspace.workspace_id}
                      issue={workspace.linked_issue}
                      trigger={
                        <button
                          type="button"
                          data-linked-issue
                          aria-label={`Issue #${workspace.linked_issue.number} · ${workspace.linked_issue.state}`}
                          onClick={(e) => e.stopPropagation()}
                          onKeyDown={(e) => {
                            if (e.key === "Enter" || e.key === " ") e.stopPropagation();
                          }}
                          className={cn(
                            "flex shrink-0 items-center gap-0.5 rounded-sm font-mono text-caption tabular-nums transition-colors duration-150 hover:text-foreground",
                            visuallyReceded
                              ? "text-subtle-foreground group-hover/card:text-muted-foreground group-focus-within/card:text-muted-foreground"
                              : "text-muted-foreground",
                          )}
                        >
                          <CircleDot aria-hidden className="size-3" />
                          #{workspace.linked_issue.number}
                        </button>
                      }
                    />
                  ))}
                {hasStats && <RowDiff workspace={workspace} />}
                <RowPr workspace={workspace} receded={visuallyReceded} />
                <span
                  data-meta-trailing
                  className="flex shrink-0 items-center justify-end gap-1.5"
                  style={{ minWidth: `${metaClusterMinWidth}px` }}
                >
                  {runningPort != null && (
                    <span
                      role="img"
                      aria-label={`Long-running process on :${runningPort}`}
                      title={`Long-running process on :${runningPort}`}
                      className={cn(
                        "flex shrink-0 items-center text-ok transition-opacity duration-150",
                        visuallyReceded && cn("opacity-60", restoreOnHover),
                      )}
                    >
                      <Terminal className="size-3" />
                    </span>
                  )}
                  <RowLogos providers={providers} receded={visuallyReceded} />
                  {workspace.notification_count > 0 && (
                    <span
                      data-notification-count
                      className="flex h-3.5 min-w-3.5 shrink-0 items-center justify-center rounded-full bg-sel px-1 text-micro font-semibold tabular-nums text-muted-foreground"
                    >
                      {workspace.notification_count}
                    </span>
                  )}
                </span>
              </div>

              {showDelegatedList && (
                <DelegatedList
                  id={delegatedListId}
                  items={delegated}
                  onOpen={(childId) => {
                    onSelect(childId, "single");
                    activateWorkspaceInteraction(childId).catch(console.error);
                  }}
                />
              )}
            </div>
        </WorkspaceHoverCard>
        </div>
      </div>
  );

  if (machine) return card;

  return (
    <WorkspaceInboxMenu
      workspace={workspace}
      repo={repo}
      settleAction={
        canSettle && !leaving
          ? { kind: "settle", onAction: () => onSettle(workspace.workspace_id) }
          : undefined
      }
      snoozeAction={
        canSnooze && !leaving
          ? {
              kind: "snooze",
              offered: true,
              onSnooze: (until) => onSnooze(workspace.workspace_id, until),
              onWake: () => {},
            }
          : undefined
      }
      unreadAction={
        unread
          ? undefined
          : { onMarkUnread: () => onMarkUnread(workspace.workspace_id) }
      }
    >
      {card}
    </WorkspaceInboxMenu>
  );
});
