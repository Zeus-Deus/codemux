/**
 * Workspace details — the floating card behind the toggle in the title
 * bar's fixed top-right cluster.
 *
 * A column of facts about the workspace, each a quiet label and its value,
 * showing only the rows that apply:
 *
 *   Project · Runs on · Branch · Pull request · Watch · Changes · Issue
 *   Agent · Tasks · Context · Subagents · Workflow · Browser · Live
 *
 * then two quiet actions: open in an editor, and the git action this
 * workspace most likely wants next (its chevron lists the rest).
 *
 * It is pinned and on by default: it sits in the workspace column's
 * top-right corner while you work, and only the toggle (or its shortcut)
 * hides it — which then sticks across restarts (`ui-store`). When the
 * column is too narrow to hold it beside the chat, it turns into a
 * light-dismiss popover in the same corner, closed until asked for.
 */
import {
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { useShallow } from "zustand/react/shallow";
import {
  ArrowDown,
  ChevronDown,
  Download,
  GitCommitHorizontal,
  GitPullRequestCreateArrow,
  SquareMenu,
  Upload,
} from "lucide-react";

import { useBackgroundBrowserSession } from "@/components/browser/background-browser-indicator";
import { Slot } from "@/contrib/react/slot";
import { useHasComposerStatus } from "@/contrib/react/use-composer-status";
import { COMPOSER_STATUS_AREA } from "@/sdk/areas";
import { openDelegatedChat } from "@/components/chat/delegation-actions";
import { TickingText } from "@/components/chat/TickingText";
import {
  humanizePrState,
  normalizePrState,
  prStatusTextClass,
} from "@/components/github/pr-status-icon";
import { IssueDetailPopover } from "@/components/github/issue-detail-popover";
import { providerLabel } from "@/components/chat/provider-logo";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Popover,
  PopoverAnchor,
  PopoverContent,
} from "@/components/ui/popover";
import { Meter } from "@/components/ui/meter";
import { Spinner } from "@/components/ui/spinner";
import { StatusIndicator, StatusSymbol } from "@/components/ui/status-indicator";
import { useActiveChatTasks } from "@/hooks/use-active-chat-tasks";
import { useEditorLauncher } from "@/hooks/use-editor-launcher";
import { showNoGitState, useInitializeGit } from "@/hooks/use-initialize-git";
import { childThreadIdOf } from "@/lib/agent-chat/delegation";
import {
  formatElapsed,
  isRunning,
  subagentElapsedMs,
  subagentPaneModel,
  subagentRowTitle,
  subagentWaves,
} from "@/lib/agent-chat/subagents";
import type { ChatViewItem } from "@/lib/agent-chat/types";
import { fallbackModelLabel } from "@/lib/agent-chat/capability-defaults";
import {
  contextUsageForProvider,
  deriveContextUsageDisplay,
  formatContextPercentage,
  formatContextTokens,
  resolveContextWindowTokens,
} from "@/lib/agent-chat/context-usage";
import { openExternalUrl } from "@/lib/open-url";
import { currentFocus, restoreFocus } from "@/lib/focus-return";
import { providerForWorkspace, providerRef } from "@/lib/source-control";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { useAgentChatStore } from "@/stores/agent-chat-store";
import {
  projectDisplayName,
  resolveProjectRoot,
  useActiveWorkspace,
  useHomeDir,
} from "@/stores/app-store";
import { useBrowserPeekStore } from "@/stores/browser-peek-store";
import { useHosts } from "@/stores/hosts-store";
import { useLocalDeviceName } from "@/stores/local-device-store";
import {
  selectCapabilities,
  selectModel,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";
import { useUIStore, type RightPanelTab } from "@/stores/ui-store";
import { useWorkspaceWorkflow } from "@/components/workflow/use-workspace-workflow";
import {
  getGitBranchInfo,
  gitFetchChanges,
  gitPullChanges,
  gitPushChanges,
} from "@/tauri/commands";
import type { AgentChatProviderKind, WorkspaceSnapshot } from "@/tauri/types";

import { EditorMenuItems } from "../editor-menu-items";
import { PaneActionButton } from "../right-panel/pane-actions";
import { PrWatchRow } from "./pr-watch-row";
import {
  DETAILS_ACTION,
  DETAILS_ACTION_CHEVRON,
  DETAILS_KEY,
  DETAILS_MENU_ICON,
  DETAILS_MONO,
  DETAILS_ROW,
  DETAILS_STATIC_ROW,
  DETAILS_TRAILING,
  DETAILS_VALUE,
} from "./styles";

const EMPTY_MESSAGES: ChatViewItem[] = [];

/** At most this many live subagents get a row of their own; the summary
 *  row below them carries the rest. */
const MAX_SUBAGENT_ROWS = 4;

// ── Placement ──
//
// Sizes are in rem so the card and its corner scale with the interface-size
// setting, like the rem-sized chrome around it.

/** Card width — T3 Code's thread details card uses the same 280px (17.5rem). */
const DETAILS_CARD_WIDTH_REM = 17.5;
/** Top edge: just under the 40px (2.5rem) title-bar band. */
const DETAILS_CARD_TOP_REM = 2.75;
/** Bottom air when the card is clipped to the window. */
const DETAILS_CARD_BOTTOM_GAP_REM = 0.75;
/** The card's inset from the column's right edge, matching its gap below
 *  the title-bar buttons. */
export const DETAILS_CARD_EDGE_GAP_REM = 0.625;
/** Shorter than this and the card is a scrolling sliver: use the popover. */
const DETAILS_CARD_MIN_HEIGHT_REM = 10;
/** Narrowest chat lane left beside a pinned card that still reads well. */
const DETAILS_CARD_MIN_LANE_REM = 39;

/**
 * The width a pinned card takes from the right of the workspace column: the
 * card and its inset from the edge. While the card is pinned the chat lane
 * gives up this much, so the conversation centres in what is left and never
 * runs under the card; the chat column's own side padding is the air
 * between them.
 */
export const DETAILS_CARD_RESERVE_REM = DETAILS_CARD_WIDTH_REM + DETAILS_CARD_EDGE_GAP_REM;

/**
 * Pinned while a readable chat lane is left beside the card in the
 * workspace column's top-right corner; otherwise `null` — the card becomes a
 * popover in that same corner. Only a surface that is one chat pane has a
 * lane to give up: a terminal, an editor or a split runs edge to edge, so a
 * pinned card would sit on its content.
 */
export function resolveDetailsCardPlacement({
  columnWidth,
  edgeGap,
  viewportHeight,
  remPx,
  soleChat,
}: {
  columnWidth: number;
  /** The card's inset from the column's right edge, px. */
  edgeGap: number;
  viewportHeight: number;
  remPx: number;
  /** The active surface is a single agent-chat pane. */
  soleChat: boolean;
}): { top: number; width: number; maxHeight: number } | null {
  if (!soleChat) return null;
  const width = DETAILS_CARD_WIDTH_REM * remPx;
  const top = DETAILS_CARD_TOP_REM * remPx;
  const lane = columnWidth - edgeGap - width;
  if (lane < DETAILS_CARD_MIN_LANE_REM * remPx) return null;
  const maxHeight = viewportHeight - top - DETAILS_CARD_BOTTOM_GAP_REM * remPx;
  if (maxHeight < DETAILS_CARD_MIN_HEIGHT_REM * remPx) return null;
  return { top, width, maxHeight };
}

/**
 * Whether the selected tab shows exactly one agent-chat pane. Resolved from
 * the active *tab*, like `workspace-main.tsx`: editor and diff tabs have no
 * surface, and selecting one leaves `active_surface_id` on the last pane
 * surface, so reading that directly would pin the card over an editor.
 */
export function isSoleChatSurface(workspace: WorkspaceSnapshot | null): boolean {
  if (!workspace) return false;
  const tab = workspace.tabs.find((t) => t.tab_id === workspace.active_tab_id);
  if (!tab?.surface_id) return false;
  const surface = workspace.surfaces.find((s) => s.surface_id === tab.surface_id);
  return surface?.root.kind === "agent_chat";
}

function subscribeResize(onChange: () => void) {
  window.addEventListener("resize", onChange);
  return () => window.removeEventListener("resize", onChange);
}

const viewportHeight = () => window.innerHeight;

const TOGGLE_SELECTOR = "[data-testid='workspace-details-toggle']";

const CARD_SCROLL = "thin-scrollbar overflow-y-auto";

/** One floating-panel recipe for both forms, so the card reads as the same
 *  object pinned or as a popover. */
const PINNED_SURFACE = cn(CARD_SCROLL, "rounded-lg bg-popover shadow-float");

const POPOVER_SURFACE = cn(CARD_SCROLL, "cm-menu-surface");

/**
 * Renders the card for the active workspace: pinned in the column's corner
 * when there is room, a light-dismiss popover in the same corner when there
 * is not. Mounted by the title bar, which owns the geometry it needs.
 */
export function WorkspaceDetailsHost({
  workspaceId,
  columnWidth,
  rightInset,
  edgeGap,
  remPx,
}: {
  workspaceId: string;
  /** Width of the workspace column (content row minus an open panel). */
  columnWidth: number;
  /** Distance from the window's right edge to the column's right edge. */
  rightInset: number;
  /** The card's inset from the column's right edge, matching its gap
   *  below the titlebar buttons. */
  edgeGap: number;
  /** The live root font size (`useRootFontPx`). */
  remPx: number;
}) {
  const height = useSyncExternalStore(subscribeResize, viewportHeight);
  const workspace = useActiveWorkspace();
  const soleChat = isSoleChatSurface(workspace);
  const placement = resolveDetailsCardPlacement({
    columnWidth,
    edgeGap,
    viewportHeight: height,
    remPx,
    soleChat,
  });
  const mode = placement ? "pinned" : "popover";
  const setMode = useUIStore((s) => s.setWorkspaceDetailsMode);
  const pinnedOpen = useUIStore((s) => s.workspaceDetailsOpen);
  const popoverOpen = useUIStore((s) => s.workspaceDetailsPopoverOpen);
  const setPopoverOpen = useUIStore((s) => s.setWorkspaceDetailsPopoverOpen);
  const setHosted = useUIStore((s) => s.setWorkspaceDetailsHosted);
  const contentRef = useRef<HTMLDivElement>(null);
  /** Set when the popover closes while focus is inside it (Escape, the
   *  shortcut, a row that navigates): focus goes back where it was before the
   *  popover opened rather than being dropped on <body>. A click elsewhere
   *  still moves focus to wherever that click lands, after this runs. */
  const restoreFocusRef = useRef(false);
  /** What had focus as the popover opened — the toggle after a click or
   *  Enter, the composer after the shortcut. */
  const focusOriginRef = useRef<HTMLElement | null>(null);

  // The toggle and its shortcut act on whichever form is showing, and the
  // chat lane makes room for a pinned card; a layout effect so the lane
  // moves in the same frame the card appears.
  useLayoutEffect(() => {
    setMode(mode);
  }, [mode, setMode]);

  // The shortcut handler gates on this, and the chat lane only makes room
  // for a card that is mounted (never under Settings, the new-project
  // screen, a utility page, a draft or a fully expanded panel).
  useLayoutEffect(() => {
    setHosted(true);
    return () => setHosted(false);
  }, [setHosted]);

  // Runs synchronously inside the store update, before React removes the
  // popover, so focus is still where the user left it.
  useEffect(
    () =>
      useUIStore.subscribe((state, prev) => {
        if (!prev.workspaceDetailsPopoverOpen && state.workspaceDetailsPopoverOpen) {
          focusOriginRef.current = currentFocus();
        }
        if (prev.workspaceDetailsPopoverOpen && !state.workspaceDetailsPopoverOpen) {
          restoreFocusRef.current =
            contentRef.current?.contains(document.activeElement) ?? false;
        }
      }),
    [],
  );

  const right = rightInset + edgeGap;
  const width = DETAILS_CARD_WIDTH_REM * remPx;

  if (placement) {
    if (!pinnedOpen) return null;
    return (
      <aside
        data-testid="workspace-details-card"
        data-mode="pinned"
        aria-label="Workspace details"
        className={cn(PINNED_SURFACE, "pointer-events-auto absolute z-20")}
        style={{
          top: placement.top,
          right,
          width: placement.width,
          maxHeight: placement.maxHeight,
        }}
      >
        <WorkspaceDetailsCard key={workspaceId} workspaceId={workspaceId} />
      </aside>
    );
  }

  return (
    <Popover open={popoverOpen} onOpenChange={setPopoverOpen}>
      {/* A zero-height anchor along the band's bottom edge, so the popover
          opens in the very corner the pinned card would occupy. */}
      <PopoverAnchor asChild>
        <span
          aria-hidden
          className="pointer-events-none absolute top-10"
          style={{ right, width, height: 0 }}
        />
      </PopoverAnchor>
      <PopoverContent
        ref={contentRef}
        align="end"
        sideOffset={remPx / 4}
        data-testid="workspace-details-card"
        data-mode="popover"
        aria-label="Workspace details"
        className={cn(
          POPOVER_SURFACE,
          "max-h-(--radix-popover-content-available-height) p-0",
        )}
        style={{ width }}
        onCloseAutoFocus={(e) => {
          e.preventDefault();
          const origin = focusOriginRef.current;
          if (restoreFocusRef.current) {
            restoreFocus(
              origin?.isConnected
                ? origin
                : document.querySelector<HTMLElement>(TOGGLE_SELECTOR),
            );
          }
          restoreFocusRef.current = false;
          focusOriginRef.current = null;
        }}
        // The toggle closes it itself; letting the outside-press close it
        // first would make that click reopen it.
        onInteractOutside={(e) => {
          const target = e.target as Element | null;
          if (target?.closest?.(TOGGLE_SELECTOR)) e.preventDefault();
        }}
      >
        <WorkspaceDetailsCard
          key={workspaceId}
          workspaceId={workspaceId}
          onNavigate={() => setPopoverOpen(false)}
        />
      </PopoverContent>
    </Popover>
  );
}

// ── Toggle ──

/** The title-bar button in the fixed corner cluster. */
export function WorkspaceDetailsToggle({ disabled = false }: { disabled?: boolean }) {
  const visible = useUIStore((s) =>
    s.workspaceDetailsMode === "pinned"
      ? s.workspaceDetailsOpen
      : s.workspaceDetailsPopoverOpen,
  );
  const toggle = useUIStore((s) => s.toggleWorkspaceDetails);
  const agentsRunning = useAgentsRunning(visible && !disabled);
  const workspace = useActiveWorkspace();
  const browserLive = !!useBackgroundBrowserSession(workspace?.workspace_id);
  const dot = visible && !disabled
    ? null
    : agentsRunning
      ? "bg-status-working"
      : browserLive
        ? "bg-status-monitoring"
        : null;

  return (
    <span className="relative flex">
      <PaneActionButton
        label="Workspace details"
        icon={SquareMenu}
        active={visible && !disabled}
        disabled={disabled}
        testId="workspace-details-toggle"
        size="titlebar"
        shortcut="toggleWorkspaceDetails"
        onClick={toggle}
      />
      {/* Hidden card, live agents or browser: a quiet dot says there is
          something to watch behind the button. */}
      {dot && (
        <span
          aria-hidden
          data-testid="workspace-details-activity-dot"
          className={cn("pointer-events-none absolute right-1 top-1 size-1.5 rounded-full", dot)}
        />
      )}
    </span>
  );
}

/** True while the closed card hides running subagents or a workflow run. */
function useAgentsRunning(cardOpen: boolean): boolean {
  const workspace = useActiveWorkspace();
  const { threadId } = useActiveChatTasks(workspace);
  const subagentsRunning = useAgentChatStore((s) => {
    if (cardOpen || !threadId) return false;
    const messages = s.threads[threadId]?.messages;
    return (
      messages?.some(
        (item) => item.kind === "subagent_run" && item.subagents.some(isRunning),
      ) ?? false
    );
  });
  const workflow = useWorkspaceWorkflow(workspace);
  return (
    !cardOpen &&
    (subagentsRunning || workflow.run?.status === "running")
  );
}

// ── Card ──

function WorkspaceDetailsCard({
  workspaceId,
  onNavigate,
}: {
  workspaceId: string;
  /** Called after a row takes the user somewhere else. The popover form
   *  closes on it; the pinned card stays, as it sits beside the panel. */
  onNavigate?: () => void;
}) {
  const workspace = useActiveWorkspace();
  const setRightPanelTab = useUIStore((s) => s.setRightPanelTab);
  if (!workspace || workspace.workspace_id !== workspaceId) return null;

  const onClose = () => onNavigate?.();
  const openPane = (pane: RightPanelTab) => {
    setRightPanelTab(workspaceId, pane);
    onClose();
  };

  return (
    <div className="flex flex-col p-1.5">
      <WorkspaceSection workspace={workspace} />
      <VersionControlSection workspace={workspace} openPane={openPane} onClose={onClose} />
      <AgentsSection workspace={workspace} openPane={openPane} onNavigate={onClose} />
      <LiveSection workspace={workspace} onOpened={onClose} />
      <ActionsFooter workspace={workspace} openPane={openPane} onClose={onClose} />
    </div>
  );
}

/** A group of rows. Every row in it may render nothing; it then hides. */
function Section({
  children,
  testId,
}: {
  children: React.ReactNode;
  testId?: string;
}) {
  return (
    <div data-testid={testId} className="flex flex-col empty:hidden">
      {children}
    </div>
  );
}

/** The label column of a row. */
function Key({ children }: { children?: React.ReactNode }) {
  return <span className={DETAILS_KEY}>{children}</span>;
}

// ── Workspace: project and where it runs ──

function WorkspaceSection({ workspace }: { workspace: WorkspaceSnapshot }) {
  const hosts = useHosts();
  const localName = useLocalDeviceName();
  const homeDir = useHomeDir();
  const isRemote = workspace.host_id !== null && workspace.host_id !== undefined;
  const deviceName = isRemote
    ? (hosts.find((h) => h.id === workspace.host_id)?.name ?? "Remote host")
    : (localName ?? "This device");
  const isWorktree = !!workspace.worktree_path;
  const projectName = projectDisplayName(resolveProjectRoot(workspace), homeDir);

  return (
    <Section testId="workspace-details-workspace">
      <div className={DETAILS_STATIC_ROW}>
        <Key>Project</Key>
        <span className={DETAILS_VALUE}>{projectName}</span>
      </div>
      <div className={DETAILS_STATIC_ROW} title={workspace.worktree_path ?? workspace.cwd}>
        <Key>Runs on</Key>
        <span className={DETAILS_VALUE}>
          {deviceName} · {isWorktree ? "Worktree" : "Local"}
        </span>
      </div>
    </Section>
  );
}

// ── Version control: branch, PR, watch, issue, changes ──

type GitOp = "push" | "publish" | "pull" | "sync" | "fetch";

const GIT_OP_BUSY: Record<GitOp, string> = {
  push: "Pushing…",
  publish: "Publishing…",
  pull: "Pulling…",
  sync: "Syncing…",
  fetch: "Fetching…",
};

const GIT_OP_NAME: Record<GitOp, string> = {
  push: "Push",
  publish: "Publish",
  pull: "Pull",
  sync: "Sync",
  fetch: "Fetch",
};

const GIT_OP_DONE: Record<GitOp, string> = {
  push: "Pushed",
  publish: "Branch published",
  pull: "Pulled",
  sync: "Synced",
  fetch: "Fetched",
};

/** The one git step this workspace most likely wants next. */
export function primaryGitAction(input: {
  changedFiles: number;
  ahead: number;
  behind: number;
  /** `null` until the branch's upstream has been read. */
  hasUpstream: boolean | null;
}): { kind: "commit" } | { kind: GitOp; label: string } {
  const { changedFiles, ahead, behind, hasUpstream } = input;
  if (changedFiles > 0) return { kind: "commit" };
  if (ahead > 0 && behind > 0) return { kind: "sync", label: `Sync ↓${behind} ↑${ahead}` };
  if (ahead > 0) return { kind: "push", label: `Push ${ahead}` };
  if (behind > 0) return { kind: "pull", label: `Pull ${behind}` };
  if (hasUpstream === false) return { kind: "publish", label: "Publish branch" };
  return { kind: "fetch", label: "Fetch" };
}

function VersionControlSection({
  workspace,
  openPane,
  onClose,
}: {
  workspace: WorkspaceSnapshot;
  openPane: (pane: RightPanelTab) => void;
  onClose: () => void;
}) {
  const homeDir = useHomeDir();
  const { initialize, initializing } = useInitializeGit(workspace);
  const branch = workspace.git_branch;

  if (!branch) {
    const showNoGit = showNoGitState(workspace, homeDir);
    return (
      <Section testId="workspace-details-git">
        {showNoGit && (
          <button
            type="button"
            onClick={initialize}
            disabled={initializing}
            className={DETAILS_ROW}
            title="Worktrees, diffs, and checkpoints need a git repository"
          >
            <Key>Git</Key>
            <span className={DETAILS_VALUE}>
              {initializing ? "Initializing…" : "Initialize Git"}
            </span>
          </button>
        )}
        {/* A watch outlives its branch; keep its Stop reachable. */}
        <PrWatchRow workspace={workspace} />
        <IssueRow workspace={workspace} />
      </Section>
    );
  }

  return (
    <Section testId="workspace-details-git">
      <BranchRow workspace={workspace} branch={branch} />
      <PullRequestRow workspace={workspace} onOpened={onClose} />
      <PrWatchRow workspace={workspace} />
      <button
        type="button"
        onClick={() => openPane("changes")}
        className={DETAILS_ROW}
      >
        <Key>Changes</Key>
        <DiffStat
          files={workspace.git_changed_files}
          additions={workspace.git_additions}
          deletions={workspace.git_deletions}
        />
      </button>
      <IssueRow workspace={workspace} />
    </Section>
  );
}

/** The workspace lives on another device rather than in a local checkout. */
function isHostBacked(workspace: WorkspaceSnapshot): boolean {
  return workspace.host_id != null || !!workspace.attach_only;
}

function BranchRow({
  workspace,
  branch,
}: {
  workspace: WorkspaceSnapshot;
  branch: string;
}) {
  const copy = () => {
    navigator.clipboard
      .writeText(branch)
      .then(() => toast.success("Branch name copied"))
      .catch(() => toast.error("Couldn't copy the branch name"));
  };
  const { git_ahead: ahead, git_behind: behind } = workspace;
  return (
    <button
      type="button"
      onClick={copy}
      className={DETAILS_ROW}
      title={`${branch} — click to copy`}
    >
      <Key>Branch</Key>
      <span className={cn(DETAILS_VALUE, DETAILS_MONO)}>{branch}</span>
      {(ahead > 0 || behind > 0) && (
        <span className={cn(DETAILS_TRAILING, "font-mono")}>
          {behind > 0 && (
            <span title={`${behind} commit${behind === 1 ? "" : "s"} behind`}>
              ↓{behind}
            </span>
          )}
          {ahead > 0 && (
            <span title={`${ahead} commit${ahead === 1 ? "" : "s"} ahead`}>
              ↑{ahead}
            </span>
          )}
        </span>
      )}
    </button>
  );
}

function PullRequestRow({
  workspace,
  onOpened,
}: {
  workspace: WorkspaceSnapshot;
  onOpened: () => void;
}) {
  const prState = normalizePrState(workspace.pr_state);
  if (!prState) return null;
  const provider = providerForWorkspace(workspace);
  const ref = workspace.pr_number
    ? providerRef(provider, workspace.pr_number)
    : provider.shortNoun;
  return (
    <button
      type="button"
      disabled={!workspace.pr_url}
      onClick={(event) => {
        if (!workspace.pr_url) return;
        void openExternalUrl(workspace.pr_url, { event });
        onOpened();
      }}
      className={DETAILS_ROW}
      aria-label={`${provider.nounTitle} ${ref}, ${humanizePrState(workspace.pr_state)}`}
      title={`Open on ${provider.name}`}
    >
      <Key>{provider.nounTitle}</Key>
      <span className={DETAILS_VALUE}>
        <span className="font-mono">{ref}</span>
        <span className={cn("text-muted-foreground", prStatusTextClass(prState))}>
          {" · "}
          {humanizePrState(workspace.pr_state)}
        </span>
      </span>
    </button>
  );
}

/** The workspace's linked issue; opens the same details popover the
 *  sidebar row does, beside the card. */
function IssueRow({ workspace }: { workspace: WorkspaceSnapshot }) {
  const issue = workspace.linked_issue;
  if (!issue) return null;
  const open = issue.state === "Open";
  return (
    <IssueDetailPopover
      workspaceId={workspace.workspace_id}
      issue={issue}
      providerKind={workspace.provider_kind}
      side="left"
      align="start"
      trigger={
        <button
          type="button"
          data-testid="workspace-details-issue"
          className={DETAILS_ROW}
          title={issue.title}
        >
          <Key>Issue</Key>
          <span className={DETAILS_VALUE}>
            <span className="font-mono">#{issue.number}</span>
            <span className="text-muted-foreground">
              {" · "}
              {open ? "Open" : "Closed"}
            </span>
          </span>
        </button>
      }
    />
  );
}

function DiffStat({
  files,
  additions,
  deletions,
}: {
  files: number;
  additions: number;
  deletions: number;
}) {
  if (files === 0) return <span className={cn(DETAILS_VALUE, "text-muted-foreground")}>clean</span>;
  const fileText = `${files} ${files === 1 ? "file" : "files"}`;
  // Untracked, binary and renamed-only files change no line counts.
  if (additions === 0 && deletions === 0) {
    return <span className={DETAILS_VALUE}>{fileText}</span>;
  }
  return (
    <span className={cn(DETAILS_VALUE, "flex items-center gap-1.5")}>
      <span>{fileText}</span>
      <span
        className={cn(DETAILS_MONO, "flex gap-1 tabular-nums")}
        aria-label={`${additions} ${additions === 1 ? "line" : "lines"} added, ${deletions} removed`}
      >
        <span className="text-ok">+{additions}</span>
        <span className="text-bad">−{deletions}</span>
      </span>
    </span>
  );
}

// ── Footer: open in an editor, and the next git step ──

function ActionsFooter({
  workspace,
  openPane,
  onClose,
}: {
  workspace: WorkspaceSnapshot;
  openPane: (pane: RightPanelTab) => void;
  onClose: () => void;
}) {
  return (
    <div
      data-testid="workspace-details-actions"
      className="flex flex-wrap items-center gap-x-3 gap-y-1 px-1 pt-1.5 empty:hidden"
    >
      <OpenInEditorAction onOpened={onClose} />
      {/* Push / pull / fetch / publish and the upstream probe run git in a
          local path. A workspace on another device (or attached in place
          there) has no local checkout to run them in, so — like the right
          panel's host-local panes — the action is left out for it. */}
      {workspace.git_branch && !isHostBacked(workspace) && (
        <GitAction workspace={workspace} openPane={openPane} />
      )}
    </div>
  );
}

function OpenInEditorAction({ onOpened }: { onOpened: () => void }) {
  const { editors, defaultEditor, defaultEditorId, isLoading, open, unavailable } =
    useEditorLauncher();
  if (unavailable) return null;

  const openWith = (editorId: string) => {
    open(editorId);
    onOpened();
  };

  return (
    <DropdownMenu>
      <div role="group" className="flex min-w-0 items-center">
        <button
          type="button"
          disabled={isLoading || !defaultEditor}
          onClick={() => defaultEditor && openWith(defaultEditor.id)}
          className={DETAILS_ACTION}
        >
          <span className="truncate">
            {defaultEditor ? `Open in ${defaultEditor.name}` : "Open in editor"}
          </span>
        </button>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            disabled={isLoading}
            aria-label="Choose editor"
            title="Choose editor"
            className={DETAILS_ACTION_CHEVRON}
          >
            <ChevronDown className="size-3" />
          </button>
        </DropdownMenuTrigger>
      </div>
      <DropdownMenuContent align="start" className="w-56">
        <EditorMenuItems
          editors={editors}
          defaultEditorId={defaultEditorId}
          onOpen={openWith}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function GitAction({
  workspace,
  openPane,
}: {
  workspace: WorkspaceSnapshot;
  openPane: (pane: RightPanelTab) => void;
}) {
  const cwd = workspace.worktree_path ?? workspace.cwd;
  // Everything this action learns or starts belongs to one checkout +
  // branch. A result that lands after the branch changed (or a publish that
  // finishes after it) describes the old branch and must not leak into the
  // new one, so state is stored against this key and ignored once stale.
  const contextKey = `${cwd}\n${workspace.git_branch ?? ""}`;
  const [upstreamByKey, setUpstreamByKey] = useState<Record<string, boolean | null>>({});
  const setUpstream = (key: string, value: boolean | null) =>
    setUpstreamByKey((current) => ({ ...current, [key]: value }));
  const [busyState, setBusyState] = useState<{ key: string; op: GitOp } | null>(null);
  const hasUpstream = upstreamByKey[contextKey] ?? null;
  const busy = busyState?.key === contextKey ? busyState.op : null;
  const provider = providerForWorkspace(workspace);
  const hasPr = normalizePrState(workspace.pr_state) !== null;

  // Ahead/behind come from the workspace snapshot; whether the branch has
  // an upstream at all (and so needs Publish rather than Push) does not.
  useEffect(() => {
    let cancelled = false;
    getGitBranchInfo(cwd)
      .then((info) => {
        if (!cancelled) setUpstream(contextKey, info.has_upstream);
      })
      .catch(() => {
        if (!cancelled) setUpstream(contextKey, null);
      });
    return () => {
      cancelled = true;
    };
  }, [contextKey, cwd, workspace.git_ahead, workspace.git_behind]);

  const run = async (op: GitOp) => {
    if (busy) return;
    const key = contextKey;
    setBusyState({ key, op });
    try {
      if (op === "fetch") await gitFetchChanges(cwd);
      else if (op === "pull") await gitPullChanges(cwd);
      else if (op === "sync") {
        await gitPullChanges(cwd);
        await gitPushChanges(cwd, false);
      } else await gitPushChanges(cwd, op === "publish" || hasUpstream === false);
      // Recorded for the branch it published, never for whichever branch is
      // current by the time it finishes.
      if (op === "publish") setUpstream(key, true);
      toast.success(GIT_OP_DONE[op]);
    } catch (err) {
      toast.failure(`${GIT_OP_NAME[op]} failed`, err);
    } finally {
      setBusyState((current) => (current?.key === key ? null : current));
    }
  };

  const primary = primaryGitAction({
    changedFiles: workspace.git_changed_files,
    ahead: workspace.git_ahead,
    behind: workspace.git_behind,
    hasUpstream,
  });

  return (
    <DropdownMenu>
      <div role="group" className="flex min-w-0 items-center">
        <button
          type="button"
          disabled={busy !== null}
          onClick={() =>
            primary.kind === "commit" ? openPane("changes") : void run(primary.kind)
          }
          className={DETAILS_ACTION}
          title={
            primary.kind === "commit"
              ? "Write a commit message in the Changes pane"
              : undefined
          }
        >
          {busy && <Spinner className="size-3 shrink-0" />}
          <span className="truncate">
            {busy
              ? GIT_OP_BUSY[busy]
              : primary.kind === "commit"
                ? "Commit"
                : primary.label}
          </span>
        </button>
        <DropdownMenuTrigger asChild>
          <button
            type="button"
            aria-label="Git actions"
            title="Git actions"
            disabled={busy !== null}
            className={DETAILS_ACTION_CHEVRON}
          >
            <ChevronDown className="size-3" />
          </button>
        </DropdownMenuTrigger>
      </div>
      <DropdownMenuContent align="start" className="w-56">
        <DropdownMenuItem onClick={() => openPane("changes")}>
          <GitCommitHorizontal className={DETAILS_MENU_ICON} />
          <span>Commit…</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          onClick={() => void run(hasUpstream === false ? "publish" : "push")}
        >
          <Upload className={DETAILS_MENU_ICON} />
          <span>{hasUpstream === false ? "Publish branch" : "Push"}</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          disabled={hasUpstream === false}
          onClick={() => void run("pull")}
        >
          <ArrowDown className={DETAILS_MENU_ICON} />
          <span>Pull</span>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => void run("fetch")}>
          <Download className={DETAILS_MENU_ICON} />
          <span>Fetch</span>
        </DropdownMenuItem>
        <DropdownMenuItem onClick={() => openPane("review")}>
          <GitPullRequestCreateArrow className={DETAILS_MENU_ICON} />
          <span>
            {hasPr ? `Review ${provider.shortNoun}` : `Create ${provider.shortNoun}`}
          </span>
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

// ── Live: tools the agent is driving in the background ──

/** Host (and port) of a page, for a row's value. */
function pageHost(url: string | null | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).host || null;
  } catch {
    return null;
  }
}

function LiveSection({
  workspace,
  onOpened,
}: {
  workspace: WorkspaceSnapshot;
  onOpened: () => void;
}) {
  const workspaceId = workspace.workspace_id;
  const session = useBackgroundBrowserSession(workspaceId);
  const peekOpen = useBrowserPeekStore((s) => s.openWorkspaceId === workspaceId);
  const togglePeek = useBrowserPeekStore((s) => s.toggle);
  const { threadId } = useActiveChatTasks(workspace);
  // Plugin chips render nothing while idle; only give them a row when one
  // is actually showing, never over an empty slot.
  const hasStatus = useHasComposerStatus({ workspaceId, threadId });
  if (!session && !hasStatus) return null;
  const host = pageHost(session?.current_url);

  return (
    <Section testId="workspace-details-live">
      {session && (
        <button
          type="button"
          data-testid="workspace-details-browser"
          data-state={peekOpen ? "open" : "closed"}
          aria-pressed={peekOpen}
          // The peek closes on any press outside it, this row included, so
          // stop the press here and let the click decide.
          onPointerDown={(e) => e.stopPropagation()}
          onClick={() => {
            togglePeek(workspaceId);
            onOpened();
          }}
          className={DETAILS_ROW}
          title={session.current_url ?? "Background browser"}
        >
          <Key>Browser</Key>
          <span className={cn(DETAILS_VALUE, host && DETAILS_MONO)}>
            {host ?? "Open"}
          </span>
        </button>
      )}
      {hasStatus && (
        <div className={DETAILS_STATIC_ROW}>
          <Key>Live</Key>
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-1 py-1">
            <Slot area={COMPOSER_STATUS_AREA} props={{ workspaceId, threadId }} />
          </div>
        </div>
      )}
    </Section>
  );
}

// ── Agents: the chat's agent and context, subagents, workflow, tasks ──

/** "Running" from a workflow run's raw status. */
function humanizeRunStatus(status: string): string {
  const text = status.replace(/_/g, " ");
  return text.charAt(0).toUpperCase() + text.slice(1);
}

function runStatusKind(status: string) {
  if (status === "running") return "working" as const;
  if (status === "failed") return "failed" as const;
  if (status === "completed" || status === "succeeded") return "done" as const;
  return "idle" as const;
}

/** Context fuller than this reads as a warning. */
const CONTEXT_WARN_PERCENT = 90;

/** The active chat's provider and model, and how full its context is. */
function AgentRows({
  threadId,
  provider,
}: {
  threadId: string | null;
  provider: AgentChatProviderKind | null;
}) {
  const settings = useAgentChatStore(
    useShallow((s) => {
      const t = threadId ? s.threads[threadId] : undefined;
      return {
        model: t?.model ?? null,
        contextWindow: t?.contextWindow ?? null,
        usage: t?.contextUsage ?? null,
      };
    }),
  );
  const caps = useProviderCapabilities((s) =>
    provider ? selectCapabilities(s, provider) : null,
  );
  if (!provider) return null;
  const model = selectModel(caps, settings.model);
  // Named the way the composer's model button names it: a model the shared
  // catalog does not list (an account-specific one) by its id, and no
  // choice yet as the provider's default.
  const modelLabel =
    model?.label ??
    (settings.model ? fallbackModelLabel(settings.model) : (caps?.models[0]?.label ?? null));
  const usage = contextUsageForProvider(settings.usage, provider);
  const display = deriveContextUsageDisplay(
    usage,
    resolveContextWindowTokens(model, settings.contextWindow),
  );
  const percent = formatContextPercentage(display.usedPercentage);
  const used = formatContextTokens(display.usedTokens);
  const max = display.maxTokens !== null ? formatContextTokens(display.maxTokens) : null;
  const contextTitle = [
    max ? `${used} of ${max} tokens` : `${used} tokens`,
    display.totalProcessedTokens !== null
      ? `${formatContextTokens(display.totalProcessedTokens)} processed`
      : null,
    display.compactsAutomatically
      ? `${providerLabel(provider)} compacts its context automatically`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");

  return (
    <>
      <div className={DETAILS_STATIC_ROW}>
        <Key>Agent</Key>
        <span className={DETAILS_VALUE}>
          {providerLabel(provider)}
          {modelLabel && ` · ${modelLabel}`}
        </span>
      </div>
      {usage && (
        <div
          data-testid="workspace-details-context"
          className={DETAILS_STATIC_ROW}
          title={contextTitle}
        >
          <Key>Context</Key>
          {display.usedPercentage !== null && percent !== null ? (
            <>
              <Meter
                value={display.usedPercentage}
                label="Context window used"
                tone={display.usedPercentage > CONTEXT_WARN_PERCENT ? "bad" : "default"}
                className="min-w-0 flex-1"
                trackClassName="w-auto flex-1"
              />
              <span className={DETAILS_TRAILING}>
                {percent} · {used}
              </span>
            </>
          ) : (
            <span className={DETAILS_VALUE}>{used} tokens</span>
          )}
        </div>
      )}
    </>
  );
}

function AgentsSection({
  workspace,
  openPane,
  onNavigate,
}: {
  workspace: WorkspaceSnapshot;
  openPane: (pane: RightPanelTab) => void;
  onNavigate: () => void;
}) {
  const { threadId, provider, tasks } = useActiveChatTasks(workspace);
  const messages = useAgentChatStore((s) =>
    threadId ? (s.threads[threadId]?.messages ?? EMPTY_MESSAGES) : EMPTY_MESSAGES,
  );
  const requestEnterSubagent = useUIStore((s) => s.requestEnterSubagent);
  const dismissed = useUIStore((s) => s.dismissedSubagentAttention);
  const workflow = useWorkspaceWorkflow(workspace);

  const model = useMemo(() => {
    if (!messages.some((item) => item.kind === "subagent_run")) return null;
    const waves = subagentWaves(messages);
    return { waves, ...subagentPaneModel(waves, new Set(dismissed)) };
  }, [messages, dismissed]);

  // Same gate as the right panel: a run still awaiting approval lives in
  // its approval card, not the Orchestration pane.
  const workflowRun =
    workflow.run && workflow.run.status !== "pending_approval" ? workflow.run : null;
  const taskList = tasks && tasks.tasks.length > 0 ? tasks.tasks : null;

  const running = model?.running ?? [];
  const shown = running.slice(0, MAX_SUBAGENT_ROWS);

  const openSubagent = (subagentId: string) => {
    // A delegated task is a real chat of its own: open its tab rather than
    // the read-only drill-in, which has nothing to show for it.
    const childThread = childThreadIdOf(subagentId);
    if (childThread) void openDelegatedChat(childThread);
    else if (threadId) requestEnterSubagent(threadId, subagentId);
    onNavigate();
  };

  const subagentSummary = model
    ? [
        running.length > 0 ? `${running.length} running` : null,
        model.finishedCount > 0 ? `${model.finishedCount} done` : null,
      ]
        .filter(Boolean)
        .join(" · ") || "0 running"
    : null;

  return (
    <Section testId="workspace-details-agents">
      <AgentRows threadId={threadId} provider={provider} />
      {taskList && (
        <button
          type="button"
          onClick={() => openPane("tasks")}
          className={DETAILS_ROW}
        >
          <Key>Tasks</Key>
          <span className={cn(DETAILS_VALUE, "tabular-nums")}>
            {taskList.filter((t) => t.status === "completed").length} of {taskList.length} done
          </span>
        </button>
      )}
      {model && (
        <button
          type="button"
          onClick={() => openPane("subagents")}
          className={DETAILS_ROW}
        >
          <Key>Subagents</Key>
          <span className={cn(DETAILS_VALUE, "tabular-nums")}>{subagentSummary}</span>
        </button>
      )}
      {shown.map((view) => (
        <button
          key={view.id}
          type="button"
          onClick={() => openSubagent(view.id)}
          className={DETAILS_ROW}
        >
          <Key />
          <span className={cn(DETAILS_VALUE, "flex items-center gap-1.5")}>
            <StatusSymbol status="working" size="sm" />
            <span className="truncate">{subagentRowTitle(view)}</span>
          </span>
          <TickingText
            className={DETAILS_TRAILING}
            compute={(now) => {
              const ms = subagentElapsedMs(view, now);
              return ms == null ? "" : formatElapsed(ms);
            }}
          />
        </button>
      ))}
      {workflowRun && (
        <button
          type="button"
          onClick={() => openPane("orchestration")}
          className={DETAILS_ROW}
        >
          <Key>Workflow</Key>
          <span className={DETAILS_VALUE}>{workflowRun.name ?? "Workflow"}</span>
          <StatusIndicator
            status={runStatusKind(workflowRun.status)}
            label={humanizeRunStatus(workflowRun.status)}
            showLabel
            size="sm"
            className="shrink-0 text-caption"
          />
        </button>
      )}
    </Section>
  );
}
