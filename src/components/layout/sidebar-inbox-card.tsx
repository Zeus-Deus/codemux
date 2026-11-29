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
  PROJECT_TAG_FILL,
  RESTORE_ON_ROW_HOVER,
  RowDiff,
  RowLogos,
  RowPr,
  RowStatus,
  rowStatusKind,
} from "./sidebar-row-parts";

/** A delegated follow-up folded into its parent's card. */
export interface DelegatedChild {
  id: string;
  title: string;
  status: ActivePaneStatus | null;
  /** Waiting on the user: a permission request or an unanswered question.
   *  Such a child also renders as its own card. */
  needsUser: boolean;
}

export interface InboxRepo {
  name: string;
  path: string;
}

/** Floor for the status line's trailing cluster: one provider logo, so a row
 *  showing nothing there still can't pull its PR out past its neighbours'. */
export const META_CLUSTER_MIN_WIDTH = 14;

/** The device a workspace's thread runs on, or null for this machine.
 *  `host_id` alone decides it. The hosts list loads asynchronously, so an id
 *  it cannot resolve yet still gets a neutral name rather than letting the
 *  sidebar pass a device thread off as local. */
export function workspaceDeviceName(
  hostId: number | null | undefined,
  hosts: readonly HostView[],
): string | null {
  if (hostId == null) return null;
  return hosts.find((h) => h.id === hostId)?.name ?? "Another device";
}

const PROVIDER_LOGO_WIDTH = 14;
/** Each logo after the first overlaps the one before it: an 18px cut-out
 *  pulled back by 5px. */
const PROVIDER_LOGO_STEP = 13;
const RUN_INDICATOR_WIDTH = 12;
/** The cluster's own `gap-1.5`. */
const META_CLUSTER_GAP = 6;

/** How much room the trailing cluster (running process, provider logos)
 *  should reserve for one list render, given the largest number of provider
 *  logos any visible row carries and whether *any* of them shows the
 *  running-process indicator.
 *
 *  Reserving per list rather than per row is the whole point: the PR sits
 *  just left of this cluster, so a row with one logo and a row with three
 *  would otherwise put their PRs at different x positions down the list.
 *  Reserving only what *this* list needs means a sidebar where nothing is
 *  running and every row has one agent pays for nothing more. A
 *  notification count can still push past the reservation; it is rare. */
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
  /** Settings → Appearance → Sidebar → Show git stats. Off hides the lines
   *  added and removed. */
  showGitStats: boolean;
  /** Coarse (~30s) clock from the parent — one interval for the whole list. */
  now: number;
  /** True while the settle animation is collapsing this card (~200ms before
   *  it re-renders as a settled row). */
  leaving: boolean;
  /** True briefly after an un-settle so the returning card eases back in. */
  justUnsettled: boolean;
  /** Set briefly when the workspace has just appeared. `"grow"` opens a row
   *  for it; `"handoff"` only fades it in, because it is replacing the
   *  "creating" stand-in that already holds its slot. */
  arrival?: "grow" | "handoff" | null;
  /** A just-created workspace whose agent has not reported yet. Fills the
   *  otherwise empty readout so the card never looks idle mid-launch. */
  starting?: boolean;
  /** 1-9 digit shown as a key on the title line while the jump modifier is
   *  held, or null when no hint should show. */
  jumpHint?: number | null;
  onSettle: (workspaceId: string) => void;
  onSnooze: (workspaceId: string, until: number) => void;
  /** A pinned card stays above every lifecycle tier. */
  pinned?: boolean;
  onUnpin?: (workspaceId: string) => void;
  /** Pin from the card itself. Pinning used to be a context-menu-only gesture,
   *  which made the one action that reorders the list the hardest to reach. */
  onPin?: (workspaceId: string) => void;
  /** Port of a long-running process detected in this workspace (a dev server,
   *  a watcher), or null when nothing is listening. Passed down as a plain
   *  number rather than resolved per card so the whole inbox holds exactly one
   *  subscription to the ports domain — see `sidebar-inbox.tsx`. */
  runningPort?: number | null;
  /** Reserved width (px) for the status line's trailing cluster, computed
   *  once per list render from the widest cluster any visible card needs. */
  metaClusterMinWidth?: number;
  /** The agent finished here since the user last opened this workspace. */
  unread: boolean;
  /** Recently returned from a snooze. The list order is static, so a woken
   *  card reappears in its old position — this mark is what carries the
   *  signal that it is back. */
  woke: boolean;
  selected: boolean;
  onSelect: (workspaceId: string, mode: "single" | "toggle" | "range") => void;
  onMarkUnread: (workspaceId: string) => void;
  /** Title of the workspace whose chat started this one (a follow-up child),
   *  or null for an ordinary workspace or one whose parent is gone. Renders a
   *  "from <parent>" link that activates the parent. A string rather than the
   *  parent snapshot so the parent's own ticks never re-render this card. */
  parentTitle?: string | null;
  /** Delegated follow-ups folded into this card instead of rendering as cards
   *  of their own. Shown as a toggle that expands into one row per child. */
  delegated?: readonly DelegatedChild[];
  /** Set for a workspace that lives on another of the account's machines. It
   *  renders like any other card, with the machine named on the status line.
   *  Lifecycle actions stay off until they can be routed to the owning
   *  machine. */
  machine?: { name: string; live: boolean } | null;
}

/** "from <parent>" on a follow-up child's card. The card itself stays an
 *  ordinary card; this is only the way back to the chat that started it. */
function ParentLink({
  parentWorkspaceId,
  parentTitle,
}: {
  parentWorkspaceId: string;
  parentTitle: string;
}) {
  const open = (e: React.SyntheticEvent) => {
    // The card root activates the child on click/Enter; the link means the
    // parent, so neither the click nor the key may reach it.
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

/** "3 delegated · 1 needs you" toggle on a parent card. Names the one count
 *  worth acting on: a child that needs the user, else finished ones. */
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
        // The card root activates the parent on click/Enter; this only
        // discloses the list.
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

/** One row per folded child, under the card's status line. A row opens that
 *  workspace, which then shows as its own card while it is open. */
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
                // The card root would otherwise activate the parent too.
                e.stopPropagation();
                onOpen(c.id);
              }}
              onContextMenu={(e) => {
                // The enclosing menu acts on the parent; none of its actions
                // may be offered from a child's row.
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

/** One workspace in the Activity sidebar: two lines, the same height whatever
 *  its state.
 *
 *  Line 1 is the title and how long it has been in its state; under the
 *  pointer the time gives way to the row's Pin / Snooze / Settle icons.
 *  Line 2 is the status, symbol and word, the project tag and a short
 *  detail (what it is blocked on, its delegated work, its parent), then at
 *  the right only what applies: the device when it is not this one, the
 *  linked issue, the lines changed on a finished row, the pull request, a
 *  running process and the provider logos.
 *
 *  Memoized: at real profile scale the inbox holds dozens of these, and the
 *  steady state is one workspace's metadata moving (a git sweep tick, an agent
 *  status flip). The parent hands over primitives plus references that survive
 *  a backend tick — the workspace object itself (structural sharing on
 *  snapshots, targeted replacement on deltas), an interned `repo`, and
 *  `useCallback`'d handlers — so this boundary actually bails out instead of
 *  paying for a comparison that always fails.
 */
export const SidebarInboxCard = memo(function SidebarInboxCard({
  workspace,
  repo,
  isActive,
  status,
  showGitStats,
  now,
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
  // The open workspace's card is brought into view when it becomes active,
  // so the sidebar always shows where you are. Keyed on `isActive` alone:
  // re-renders never touch the user's own scroll. The first paint jumps (a
  // glide on load is motion for nothing); later switches glide unless the
  // user asked for reduced motion. The sticky header reserves its height as
  // the scroller's scroll-padding (`SidebarStickyHeader`), so `nearest` stops
  // below it rather than under it.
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

  // Observe status transitions so elapsed labels ("26m") can be derived
  // client-side — the backend stamps no status-changed-at.
  const observeStatus = useSidebarDensityStore((s) => s.observeStatus);
  useEffect(() => {
    observeStatus(workspace.workspace_id, status);
  }, [observeStatus, workspace.workspace_id, status]);
  const settledAt = useSidebarDensityStore(
    (s) => s.settledAt[workspace.workspace_id],
  );
  const statusMark = useSidebarDensityStore(
    (s) => s.statusSince[workspace.workspace_id],
  );

  // Radix portals the open Snooze menu out of this card, so once it opens the
  // pointer is no longer over the card and focus no longer sits inside it —
  // the CSS-only hover/focus swap below would hide the trigger mid-interaction
  // and Radix would close the menu it is anchored to. Tracking the open state
  // lets us pin the action cluster on for exactly as long as the menu lives.
  const [snoozeMenuOpen, setSnoozeMenuOpen] = useState(false);
  const [delegatedOpen, setDelegatedOpen] = useState(false);
  const delegatedListId = useId();
  const showDelegatedList = delegatedOpen && delegated !== undefined;

  // Wake times are resolved the moment the menu opens, never while the list
  // renders. Sharing the inbox's coarse (~30s) clock made "In 1 hour" mean "an
  // hour from up to half a minute ago" by the time it was clicked, and it made
  // every card in the sidebar re-render on every tick to keep a menu fresh that
  // nobody had opened — the exact cost that shows up with many workspaces.
  const [snoozePresets, setSnoozePresets] = useState<SnoozePreset[]>([]);
  const handleSnoozeMenuOpenChange = (open: boolean) => {
    if (open) setSnoozePresets(computeSnoozePresets(Date.now(), getTimeFormat()));
    setSnoozeMenuOpen(open);
  };

  const handleActivate = () => {
    // Opening another machine's workspace needs commands routed to it, which
    // is the next layer of the environments work.
    if (machine) return;
    activateWorkspaceInteraction(workspace.workspace_id).catch(console.error);
  };

  /** A plain activation (click, Enter, Space) also collapses any multi-select
   *  down to this card — otherwise navigating away would leave an invisible
   *  selection behind that the next bulk action would silently act on. */
  const selectAndActivate = () => {
    onSelect(workspace.workspace_id, "single");
    handleActivate();
  };

  const handleClick = (e: React.MouseEvent) => {
    if (machine) return;
    const mode =
      e.metaKey || e.ctrlKey ? "toggle" : e.shiftKey ? "range" : null;
    if (mode) {
      // A modified click is a selection gesture, not navigation: activating
      // here would yank the user into a workspace they were only ticking off
      // for a bulk action. preventDefault also keeps the shift-click from
      // painting a text selection across the cards it spans.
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

  const isWorking = status === "working";
  const isNeeds = status === "permission";
  const blockerText = isNeeds ? permissionBlockerText(workspace) : null;
  const isDone = status === "review";

  // Bright vs dim. Prominence is reserved for the rows that want a human now:
  // the workspace you are in, one blocked on you, one that has finished and
  // wants a review, one holding output you have not read, one that just came
  // back from a snooze, and anything ticked for a bulk action. A quietly
  // working, monitoring or idle-and-read row sits back in the quiet ink.
  //
  // Dim is a colour, never an opacity on the row: a blanket fade would also
  // swallow the one thing a background row still has to say, what its agent
  // is doing. So the status word keeps its own tone and weight on a dim row;
  // only the title and the badges step back. Hovering or focusing the row
  // restores the title, so nothing is ever hidden — only ranked.
  const receded =
    !isActive &&
    !selected &&
    !unread &&
    !woke &&
    (status === "working" || status === "monitoring" || status === null);

  // Settle safety net: a live or blocked agent can never be swept out of
  // sight. Finished ("review"), monitoring and idle cards all offer Settle —
  // sweeping completed work aside is the whole point of the gesture, and a
  // workspace left babysitting CI is exactly the kind of thing a user parks.
  // Pinned cards are exempt: the pin is a visibility override that parking
  // would silently defeat.
  const canSettle =
    !machine && !pinned && status !== "working" && status !== "permission";

  // Snooze hides the card just as thoroughly as Settle does, so it rides the
  // same guardrail rather than restating it — a second copy of the condition
  // is exactly how a later edit to one of them quietly opens a hole that lets
  // live or blocked work be buried.
  const canSnooze = canSettle;

  // While an agent is live and a linked issue exists, the card title IS the
  // work (issue title); the worktree name stays reachable through the hover
  // card. Idle cards keep the workspace name.
  const displayTitle =
    status !== null && workspace.linked_issue
      ? workspace.linked_issue.title
      : workspace.title;

  // Lines changed are the result of finished work, so they show on a Done
  // row only; the hover card has them for every other state.
  const hasStats =
    isDone &&
    showGitStats &&
    (workspace.git_additions > 0 || workspace.git_deletions > 0);

  // How long the row has been in its state: since the agent started working,
  // asked, or began monitoring; since the work ended for an idle row. A Done
  // row says Done and nothing else.
  const statusTime =
    status !== null && status !== "review" && statusMark?.status === status
      ? formatElapsed(now - statusMark.at)
      : null;
  const idleTime =
    status === null && settledAt != null ? formatElapsed(now - settledAt) : null;
  const rowTime = statusTime ?? idleTime;

  // The official logo of each agent provider chatting in this workspace.
  const providers = getWorkspaceProviders(workspace.surfaces);

  // With the Snooze menu open the swap can no longer be driven by hover/focus
  // (both have left the card for the portal), so it is driven by state
  // instead — the actions stay up and the time stays down until the menu
  // closes and Radix returns focus to the trigger inside the card.
  const actionsPinned = snoozeMenuOpen;
  const visuallyReceded = receded && !actionsPinned;
  /** Restores a receded element under the pointer or keyboard focus. */
  const restoreOnHover = RESTORE_ON_ROW_HOVER;

  const showStarting = starting && status === null;

  /** Shared shape for the title line's hover actions: bare icons in quiet
   *  ink that resolve to full ink on their own hover, each with a hit area a
   *  little larger than the glyph so a near miss doesn't fall through to the
   *  row and navigate away. */
  const actionIconClass = cn(
    "relative flex size-5 shrink-0 items-center justify-center rounded-sm border-none bg-transparent p-0",
    "text-subtle-foreground transition-colors duration-150 hover:text-foreground",
  );

  const statusReadout = <RowStatus status={status} starting={starting} />;

  const detail = (
    <span className="flex min-w-0 flex-1 items-center gap-2">
      {/* What a needs-you row is blocked on, when it adds something: the
          generic fallback only repeats "Needs you". */}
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

  // The animated wrapper. Another machine's workspace gets no context menu:
  // every entry acts on a local workspace.
  const card = (
      <div
        data-inbox-card-motion
        className={cn(
          "overflow-hidden transition-[max-height,opacity] duration-250 ease-out",
          // Off-screen rows stop costing layout and paint. At 50+ workspaces
          // the inbox is several viewports tall and every row was laying out
          // and painting on each coarse tick even when nowhere near the
          // scrollport. `content-visibility: auto` skips exactly that work and
          // nothing else.
          //
          // Deliberately NOT a virtualizer: these rows stay mounted, so in-page
          // find, focus and tab order, the Alt+1..9 jump targets, the forced
          // "you are here" row, and every per-row effect keep working.
          //
          // The intrinsic size is the row's resting height (two lines and 8px
          // of padding top and bottom); the `auto` keyword replaces it with
          // the row's true size once it has rendered once.
          "[content-visibility:auto] [contain-intrinsic-size:auto_54px]",
          leaving
            ? "max-h-0 opacity-0"
            : // An open delegated list grows with its parent's child count.
              showDelegatedList
              ? "max-h-none opacity-100"
              : "max-h-40 opacity-100",
          justUnsettled && "rise-in",
          arrival === "grow" && "card-in",
          arrival === "handoff" && "rise-in",
        )}
      >
        {/* Hover details live on the inner row, not on the animation wrapper
            above — that wrapper is already the ContextMenuTrigger, and two
            `asChild` triggers must not compose onto the same node. The plain
            div is the `card-in` grid row. */}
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
              // Pin / Snooze / Settle are pointer shortcuts and stay out of
              // the Tab order; the keyboard reaches the same actions (and
              // more) through the context menu on the focused row.
              aria-description="Shift+F10 for actions"
              data-inbox-card={workspace.workspace_id}
              data-receded={visuallyReceded || undefined}
              ref={cardRef}
              aria-current={isActive ? "page" : undefined}
              data-selected={selected || undefined}
              data-unread={unread || undefined}
              onClick={handleClick}
              onKeyDown={(e) => {
                // Same guard the settled and snoozed rows use: this row hosts
                // its own buttons (PR, snooze menu), and a key press on one
                // of those bubbles up here. Without the target check, Enter
                // on the PR would open the PR *and* yank the main pane onto
                // the workspace, and Space would never reach the button at
                // all — the preventDefault below would eat its native click.
                if (e.target === e.currentTarget && isContextMenuKey(e)) {
                  e.preventDefault();
                  openContextMenuAt(e.currentTarget);
                  return;
                }
                if (!isRowActivationKey(e)) return;
                // Space would otherwise scroll the sidebar as it activates
                // the row.
                if (e.key === " ") e.preventDefault();
                selectAndActivate();
              }}
              className={cn(
                "group/card relative flex cursor-pointer flex-col gap-0.75 rounded-control p-2",
                // select-none: a shift-click range gesture would otherwise
                // drag a text highlight across every row it spans.
                "select-none transition-[background-color,box-shadow] duration-150",
                // Hover and the open workspace share one soft fill.
                isActive ? "bg-sel" : "hover:bg-sel",
                // Multi-select adds a ring in the stronger line over the
                // fill, so "ticked for a bulk action" never competes with
                // "this is the workspace you're looking at" for one signal.
                selected && "bg-sel ring-1 ring-inset ring-line-strong",
              )}
            >
              {/* Carries the stand-in's progress hairline through the
                  hand-off until the agent reports in. */}
              {showStarting && <CardProgressSweep />}

              <div className="flex h-5 min-w-0 items-center gap-2">
                {/* No visible unread dot: a bright title already says "look
                    here". Screen readers still get it spelled out. */}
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
                {/* Resting pin marker. It hides under the pointer, where the
                    row's own Pin / Unpin icon takes its claim. */}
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
                {rowTime && (
                  <span
                    data-row-time
                    aria-hidden={isWorking || undefined}
                    className={cn(
                      "shrink-0 text-caption tabular-nums text-subtle-foreground",
                      !machine &&
                        (actionsPinned
                          ? "hidden"
                          : "group-hover/card:hidden group-focus-within/card:hidden"),
                    )}
                  >
                    {rowTime}
                  </span>
                )}
                {/* Hover/focus-revealed actions. Pin is unconditional — it
                    is the one action with no guardrail. Snooze and Settle ride
                    the settle guardrail together, so a live or blocked agent
                    reveals a pin and nothing else. */}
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
                          // Every action here stops propagation: these buttons
                          // sit inside the row's own click target, and without
                          // this a pin or a snooze would also yank the main
                          // pane onto the workspace being filed away.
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
                          {/* The relative label says how far, never when.
                              "Next week" without this is a deferral the user
                              has to guess the length of. */}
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
                    PROJECT_TAG_FILL,
                    "transition-opacity duration-150",
                    visuallyReceded && cn("opacity-60", restoreOnHover),
                  )}
                />
                {detail}
                <AgentQuestionBadge workspaceId={workspace.workspace_id} />
                {/* "Woke": the list keeps a stable order, so a card returning
                    from a snooze slots back where it was and nothing about its
                    position says it moved. This mark is the only signal. */}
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
                {/* Where the thread runs. A local row shows nothing: this
                    machine is the default. */}
                {deviceName && (
                  <span
                    role="img"
                    aria-label={`Runs on ${deviceLabel}`}
                    title={`Runs on ${deviceLabel}`}
                    // A crowded row would cut the name down to a letter, which
                    // names nothing. The line wraps instead: below a few
                    // characters the name drops onto a clipped second line and
                    // the icon stays, right-aligned, with the tooltip.
                    className="flex h-4 min-w-3 max-w-20 shrink flex-wrap content-start items-center justify-end gap-x-1 overflow-hidden text-caption text-muted-foreground"
                  >
                    {/* `my-0.5` makes the icon's line the full 16px, so the
                        wrapped line starts exactly at the clip. */}
                    <Server aria-hidden className="my-0.5 size-3 shrink-0" />
                    <span className="min-w-0 max-w-max shrink grow basis-7 truncate leading-4">
                      {deviceName}
                    </span>
                  </span>
                )}
                {workspace.linked_issue &&
                  (machine ? (
                    // The popover fetches issue details through this machine's
                    // backend, which does not know another machine's
                    // workspace, so a remote row shows the same mark as a
                    // static summary.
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
                            // Dim is the quiet ink, never an opacity on text.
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
                {/* The trailing cluster keeps the far-right column. Its
                    reserved min-width, sized once per list render (see
                    `metaClusterWidth`), is what keeps the PR at the same x
                    on every row. */}
                <span
                  data-meta-trailing
                  className="flex shrink-0 items-center justify-end gap-1.5"
                  style={{ minWidth: `${metaClusterMinWidth}px` }}
                >
                  {/* A dev server or watcher the user started is still holding
                      a port — easy to forget and expensive to leave running. */}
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
                    // Same as opening any card: navigation ends a multi-select.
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
              // An active card can only defer, never wake — waking belongs to
              // the snoozed row shape, which passes kind: "wake" instead.
              onWake: () => {},
            }
          : undefined
      }
      unreadAction={
        // Offering "Mark unread" on a card that already reads as unread would
        // be a menu entry that visibly does nothing.
        unread
          ? undefined
          : { onMarkUnread: () => onMarkUnread(workspace.workspace_id) }
      }
    >
      {card}
    </WorkspaceInboxMenu>
  );
});
