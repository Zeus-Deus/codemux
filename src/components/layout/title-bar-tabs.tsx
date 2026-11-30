import { requestCloseTab } from "@/lib/close-guard";
import { useCallback, useEffect, useRef, useState } from "react";
import {
  ChevronDown,
  FileCode,
  GitCompare,
  Globe,
  MessageSquare,
  Terminal,
  X,
} from "lucide-react";

import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChatForkMenuItems } from "@/components/chat/ChatFork";
import {
  SessionHistoryList,
  useSessionHistory,
} from "@/components/chat/session-history-menu";
import { PresetIcon } from "@/components/icons/preset-icon";
import { ProviderLogo } from "@/components/chat/provider-logo";
import { StatusIndicator } from "@/components/ui/status-indicator";
import { useAgentChatSessionActions } from "@/hooks/use-agent-chat-session-actions";
import {
  BAND_ACTIVE_FILL,
  BAND_CONTROL_RADIUS,
} from "@/components/layout/titlebar-control-style";
import { getHighestPriorityStatus } from "@/lib/pane-status";
import { cn } from "@/lib/utils";
import { useTabReorder, type PillReorderHandlers } from "@/lib/tab-reorder";
import { useHorizontalWheelScroll } from "@/lib/wheel";
import { useAppStore } from "@/stores/app-store";
import { activateTab, reorderTabs } from "@/tauri/commands";
import type {
  ActivePaneStatus,
  PaneNodeSnapshot,
  PaneStatus,
  TabKind,
  TabSnapshot,
  WorkspaceSnapshot,
} from "@/tauri/types";

import { TabDropIndicator } from "./tab-drop-indicator";
import {
  EditorDirtyDot,
  TabContextMenu,
  TabTitleInput,
  middleClickCloseProps,
  useTabRename,
} from "./tab-strip-actions";
import { reportFailure } from "@/lib/toast";

type AgentChatPaneNode = Extract<PaneNodeSnapshot, { kind: "agent_chat" }>;

// Stable empty ref so the pane_statuses selector doesn't return a fresh
// object every render (which would loop useSyncExternalStore).
const EMPTY_PANE_STATUSES: Record<string, PaneStatus> = {};

const tabKindIcon: Record<TabKind, React.ReactNode> = {
  terminal: <Terminal className="size-3" />,
  browser: <Globe className="size-3" />,
  diff: <GitCompare className="size-3" />,
  editor: <FileCode className="size-3" />,
};

function collectPaneIds(node: PaneNodeSnapshot): string[] {
  if (node.kind === "split") return node.children.flatMap(collectPaneIds);
  return [node.pane_id];
}

function chatTabIcon(pane: AgentChatPaneNode | null): React.ReactNode {
  if (pane?.provider) return <ProviderLogo provider={pane.provider} className="size-3.5" />;
  return <MessageSquare className="size-3.5" />;
}

function tabIcon(tab: TabSnapshot, chatPane: AgentChatPaneNode | null): React.ReactNode {
  if (chatPane) return chatTabIcon(chatPane);
  if (tab.icon) return <PresetIcon icon={tab.icon} className="size-3" />;
  return tabKindIcon[tab.kind];
}

// Only the active tab wears a fill. Inactive tabs are bare labels at rest and
// pick up the soft fill on approach, so a strip of tabs reads as one row of
// labels with one thing chosen rather than a row of boxes.
//
// The leading slot is the tab's close button: it shows the tab's provider
// logo or kind icon, which turns into the × on hover or keyboard focus (and
// stays a × on touch, where there is no hover). Same footprint either way, so
// the tab never changes size. The button is a 24px target around the glyph:
// `pl-1` plus its inset puts the icon 10px in, matching `pr-2.5`.
const PILL_BASE = cn(
  "group/tab flex h-7 shrink-0 items-center gap-1 pl-1 pr-2.5 text-label transition-colors duration-100",
  BAND_CONTROL_RADIUS,
);
const PILL_ACTIVE = cn(BAND_ACTIVE_FILL, "text-foreground font-semibold");
const PILL_INACTIVE =
  "font-medium text-muted-foreground hover:bg-sel hover:text-foreground";
// `order-first`: drawn leading but kept after the label in the DOM, so the
// label stays the tab's first stop for Tab and for the rename input's
// refocus, which lands on the pill's first button.
const CLOSE_BTN =
  "group/close order-first -mr-1 flex size-6 shrink-0 items-center justify-center rounded-sm transition-colors duration-100 hover:bg-sel hover:text-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring";
const CLOSE_ICON =
  "flex shrink-0 items-center group-hover/tab:hidden group-focus-visible/close:hidden pointer-coarse:hidden";
const CLOSE_X =
  "hidden size-3 group-hover/tab:block group-focus-visible/close:block pointer-coarse:block";

/**
 * A tab's label. The selected tab is set in a heavier weight; an invisible,
 * zero-height heavy copy (a pseudo-element, so it is not read or matched as
 * text) reserves that width at all times, so selecting a tab only repaints
 * it and nothing to its right shifts.
 */
function TabLabel({ title }: { title: string }) {
  return (
    <span
      data-label={title}
      className="flex max-w-32.5 min-w-0 flex-col after:invisible after:h-0 after:overflow-hidden after:whitespace-nowrap after:font-semibold after:content-[attr(data-label)]"
    >
      <span className="truncate">{title}</span>
    </span>
  );
}

/** The pill's leading control: the tab's kind icon, a × on reveal. */
function TabCloseButton({
  icon,
  title,
  onClose,
}: {
  icon: React.ReactNode;
  /** Names the tab, so a screen reader's button list tells closes apart. */
  title: string;
  onClose: (e: React.MouseEvent) => void;
}) {
  return (
    <button
      type="button"
      data-no-drag
      onClick={onClose}
      aria-label={`Close ${title}`}
      title="Close tab"
      className={CLOSE_BTN}
    >
      <span className={CLOSE_ICON}>{icon}</span>
      <X className={CLOSE_X} />
    </button>
  );
}

interface TitleBarTabsProps {
  workspace: WorkspaceSnapshot;
}

/** Width of the edge fade that marks tabs scrolled out of view. */
const EDGE_FADE_PX = 16;

/** Which ends of a horizontal scroller have content hidden past them. */
function useOverflowEdges(scroller: HTMLElement | null, contentKey: string) {
  const [edges, setEdges] = useState({ start: false, end: false });
  useEffect(() => {
    if (!scroller) return;
    const update = () => {
      const start = scroller.scrollLeft > 0;
      const end =
        scroller.scrollLeft + scroller.clientWidth < scroller.scrollWidth - 1;
      setEdges((prev) =>
        prev.start === start && prev.end === end ? prev : { start, end },
      );
    };
    update();
    scroller.addEventListener("scroll", update, { passive: true });
    const observer =
      typeof ResizeObserver === "undefined" ? null : new ResizeObserver(update);
    observer?.observe(scroller);
    // Once the island runs out of band width the scroller's own box stops
    // changing, so a pill growing or shrinking (a rename, the active chat
    // tab gaining its chevron) is only seen through the pills themselves.
    for (const pill of Array.from(scroller.children)) observer?.observe(pill);
    return () => {
      scroller.removeEventListener("scroll", update);
      observer?.disconnect();
    };
  }, [scroller, contentKey]);
  return edges;
}

/** Re-reveals the active pill whenever the strip changes width. Activation
 *  alone is not enough: a panel or sidebar growing, or the window shrinking,
 *  narrows the strip after the fact and can push the selected tab out. */
function useKeepActiveTabInView(
  scroller: HTMLElement | null,
  activeTabId: string | null,
) {
  const activeTabIdRef = useRef(activeTabId);
  activeTabIdRef.current = activeTabId;
  useEffect(() => {
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => {
      const id = activeTabIdRef.current;
      if (!id) return;
      Array.from(scroller.querySelectorAll<HTMLElement>("[data-tab-id]"))
        .find((el) => el.dataset.tabId === id)
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    });
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [scroller]);
}

function edgeFadeMask(start: boolean, end: boolean): string | undefined {
  if (!start && !end) return undefined;
  const from = start ? `transparent, black ${EDGE_FADE_PX}px` : "black";
  const to = end ? `black calc(100% - ${EDGE_FADE_PX}px), transparent` : "black";
  return `linear-gradient(to right, ${from}, ${to})`;
}

/**
 * Workspace tabs merged into the title bar for GUI chrome. Each tab is a
 * compact pill; the active chat tab grows a chevron that opens the shared
 * session-history dropdown. Live subagent status no longer rides an
 * inline pill here — it lives in the `ComposerStrip` docked above
 * the composer. Tabs stay backend-owned — activation/close/reorder/rename go
 * through the existing commands, and the right-click menu, middle-click close
 * and inline rename are shared with the legacy `TabBar`. Reorder is a pointer-driven drag (see
 * `@/lib/tab-reorder`) rather than the legacy TabBar's HTML5 DnD.
 */
export function TitleBarTabs({ workspace }: TitleBarTabsProps) {
  const paneStatuses = useAppStore(
    (s) => s.appState?.pane_statuses ?? EMPTY_PANE_STATUSES,
  );

  // Per-tab status = highest-priority status across the tab's panes.
  const tabStatusMap = new Map<string, ActivePaneStatus>();
  for (const tab of workspace.tabs) {
    if (!tab.surface_id) continue;
    const surface = workspace.surfaces.find(
      (s) => s.surface_id === tab.surface_id,
    );
    if (!surface) continue;
    const ids = collectPaneIds(surface.root);
    const statuses: (PaneStatus | undefined)[] = ids.map(
      (id) => paneStatuses[id],
    );
    const highest = getHighestPriorityStatus(statuses);
    if (highest) tabStatusMap.set(tab.tab_id, highest);
  }

  // Tabs stay backend-owned, so a drop hands the new order to the reorder
  // command rather than a store. Shared with the right panel's pane deck —
  // see `@/lib/tab-reorder`.
  const tabIds = workspace.tabs.map((t) => t.tab_id);
  const commitReorder = useCallback(
    (ids: string[]) => {
      reorderTabs(workspace.workspace_id, ids).catch(console.error);
    },
    [workspace.workspace_id],
  );
  const { containerRef, dragTabId, dropIndicatorLeft, getPillProps } =
    useTabReorder<HTMLDivElement>(tabIds, commitReorder);

  // Let tabs scroll with a normal vertical mouse wheel once they overflow,
  // same fix as the preset bar: `overflow-x: auto` only responds to native
  // horizontal wheel/trackpad input on its own (verified on the WebKit
  // webview — a vertical wheel over the bar moved `scrollLeft` by 0).
  // Attached natively so the gesture can be consumed rather than also
  // scrolling an ancestor. See `@/lib/wheel`.
  const attachWheelScroll = useHorizontalWheelScroll<HTMLDivElement>();
  // The scroller is also the reorder hook's measurement container, so both
  // consumers are fed from one ref callback.
  const [scroller, setScroller] = useState<HTMLDivElement | null>(null);
  const setScrollerNode = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node;
      attachWheelScroll(node);
      setScroller(node);
    },
    [attachWheelScroll, containerRef],
  );
  // The strip hides its scrollbar, so a fade on whichever edge has tabs
  // past it is the only hint that more tabs exist.
  const edges = useOverflowEdges(scroller, tabIds.join("\n"));
  const mask = edgeFadeMask(edges.start, edges.end);
  useKeepActiveTabInView(scroller, workspace.active_tab_id);

  return (
    <div
      ref={setScrollerNode}
      // `scroll-px-4` matches EDGE_FADE_PX so a pill scrolled into view
      // stops clear of the fade instead of losing its close button to it.
      className="no-scrollbar relative flex min-w-0 scroll-px-4 items-center gap-0.5 overflow-x-auto"
      data-testid="titlebar-tabs-scroll"
      data-overflow-start={edges.start ? "" : undefined}
      data-overflow-end={edges.end ? "" : undefined}
      style={mask ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
    >
      {dragTabId && dropIndicatorLeft !== null && (
        <TabDropIndicator left={dropIndicatorLeft} />
      )}
      {workspace.tabs.map((tab) => {
        const surface = tab.surface_id
          ? workspace.surfaces.find((s) => s.surface_id === tab.surface_id)
          : undefined;
        const chatPane =
          surface && surface.root.kind === "agent_chat"
            ? (surface.root as AgentChatPaneNode)
            : null;
        const isActive = tab.tab_id === workspace.active_tab_id;
        const status = tabStatusMap.get(tab.tab_id) ?? null;
        const reorderProps = getPillProps(tab.tab_id);
        const isDragging = dragTabId === tab.tab_id;

        if (isActive && chatPane) {
          return (
            <ActiveChatTab
              key={tab.tab_id}
              workspace={workspace}
              tab={tab}
              pane={chatPane}
              status={status}
              reorderProps={reorderProps}
              isDragging={isDragging}
            />
          );
        }

        return (
          <TitleBarTab
            key={tab.tab_id}
            workspace={workspace}
            tab={tab}
            isActive={isActive}
            chatPane={chatPane}
            status={status}
            reorderProps={reorderProps}
            isDragging={isDragging}
          />
        );
      })}
    </div>
  );
}

/** Keeps the selected pill visible when it is activated from outside the
 *  strip (Ctrl+1..9, the palette) while it sits past the clipped edge. */
function useScrollIntoViewWhenActive(isActive: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!isActive) return;
    ref.current?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
  }, [isActive]);
  return ref;
}

interface TitleBarTabProps {
  workspace: WorkspaceSnapshot;
  tab: TabSnapshot;
  isActive: boolean;
  chatPane: AgentChatPaneNode | null;
  status: ActivePaneStatus | null;
  reorderProps: PillReorderHandlers;
  isDragging: boolean;
}

function TitleBarTab({
  workspace,
  tab,
  isActive,
  chatPane,
  status,
  reorderProps,
  isDragging,
}: TitleBarTabProps) {
  const ref = useScrollIntoViewWhenActive(isActive);
  const handleActivate = () => {
    if (!isActive) {
      activateTab(workspace.workspace_id, tab.tab_id).catch(reportFailure("Couldn't switch tabs"));
    }
  };
  const rename = useTabRename();
  const close = () => {
    requestCloseTab(workspace.workspace_id, tab.tab_id).catch(reportFailure("Couldn't close the tab"));
  };
  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    close();
  };

  return (
    <TabContextMenu
      workspace={workspace}
      tabId={tab.tab_id}
      onRename={rename.start}
    >
      <div
        {...reorderProps}
        {...middleClickCloseProps(close)}
        ref={ref}
        className={cn(
          PILL_BASE,
          isActive ? PILL_ACTIVE : PILL_INACTIVE,
          isDragging && "opacity-40",
        )}
      >
        {rename.renaming ? (
          <TabTitleInput
            workspaceId={workspace.workspace_id}
            tabId={tab.tab_id}
            title={tab.title}
            onDone={rename.stop}
          />
        ) : (
          <button
            type="button"
            className="flex min-w-0 items-center gap-1.5"
            onClick={handleActivate}
            onDoubleClick={rename.start}
            aria-current={isActive ? "page" : undefined}
            title={tab.title}
          >
            <TabLabel title={tab.title} />
            {tab.kind === "editor" && <EditorDirtyDot tabId={tab.tab_id} />}
            {status && <StatusIndicator status={status} size="sm" />}
            {/* An inactive chat tab keeps the active one's chevron slot,
                unseen, so switching tabs only repaints: no pill changes
                width and nothing to its right shifts. */}
            {chatPane && <ChevronDown className="invisible size-3 shrink-0" aria-hidden />}
          </button>
        )}
        <TabCloseButton
          icon={tabIcon(tab, chatPane)}
          title={tab.title}
          onClose={handleClose}
        />
      </div>
    </TabContextMenu>
  );
}

/**
 * The chat's session history: past sessions of this pane's project, a new
 * chat, and the fork actions. `trigger` renders the control that opens it,
 * given whether it is open.
 */
function ChatHistoryMenu({
  workspace,
  pane,
  trigger,
}: {
  workspace: WorkspaceSnapshot;
  pane: AgentChatPaneNode;
  trigger: (open: boolean) => React.ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const workspaceId = workspace.workspace_id;
  const { cwd, handleSelect, handleNewChat } = useAgentChatSessionActions(pane);
  const { sessions, loading, handleDelete } = useSessionHistory({
    open,
    workspaceId,
    cwd,
  });
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>{trigger(open)}</DropdownMenuTrigger>
      <DropdownMenuContent
        align="start"
        className="max-h-100 w-72 overflow-y-auto"
        data-testid="titlebar-chat-history"
      >
        <SessionHistoryList
          sessions={sessions}
          loading={loading}
          activeThreadId={pane.thread_id}
          onSelect={handleSelect}
          onNewChat={handleNewChat}
          onDelete={handleDelete}
          closeMenu={() => setOpen(false)}
          footerItem={
            <ChatForkMenuItems
              threadId={pane.thread_id}
              provider={pane.provider ?? "claude"}
              workspaceId={workspaceId}
            />
          }
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function HistoryChevron({ open }: { open: boolean }) {
  return (
    <ChevronDown
      className={cn(
        "size-3 shrink-0 text-subtle-foreground transition-transform duration-150",
        open && "rotate-180",
      )}
    />
  );
}

interface ActiveChatTabProps {
  workspace: WorkspaceSnapshot;
  tab: TabSnapshot;
  pane: AgentChatPaneNode;
  status: ActivePaneStatus | null;
  reorderProps: PillReorderHandlers;
  isDragging: boolean;
}

function ActiveChatTab({
  workspace,
  tab,
  pane,
  status,
  reorderProps,
  isDragging,
}: ActiveChatTabProps) {
  const ref = useScrollIntoViewWhenActive(true);
  const workspaceId = workspace.workspace_id;
  const rename = useTabRename();
  const close = () => {
    requestCloseTab(workspaceId, tab.tab_id).catch(reportFailure("Couldn't close the tab"));
  };
  const handleClose = (e: React.MouseEvent) => {
    e.stopPropagation();
    close();
  };

  // Rename is reached from the context menu only: a click on the label
  // already opens the session-history dropdown.
  return (
    <TabContextMenu
      workspace={workspace}
      tabId={tab.tab_id}
      onRename={rename.start}
    >
      <div
        {...reorderProps}
        {...middleClickCloseProps(close)}
        ref={ref}
        className={cn(PILL_BASE, PILL_ACTIVE, isDragging && "opacity-40")}
      >
        {rename.renaming ? (
          <TabTitleInput
            workspaceId={workspaceId}
            tabId={tab.tab_id}
            title={tab.title}
            onDone={rename.stop}
          />
        ) : (
          <ChatHistoryMenu
            workspace={workspace}
            pane={pane}
            trigger={(open) => (
              <button
                type="button"
                className="flex min-w-0 items-center gap-1.5"
                aria-current="page"
                title={tab.title}
                data-testid="titlebar-chat-tab-trigger"
              >
                <TabLabel title={tab.title} />
                {status && <StatusIndicator status={status} size="sm" />}
                <HistoryChevron open={open} />
              </button>
            )}
          />
        )}
        <TabCloseButton
          icon={chatTabIcon(pane)}
          title={tab.title}
          onClose={handleClose}
        />
      </div>
    </TabContextMenu>
  );
}

/**
 * The window's heading: the project, quietly, then the workspace title.
 *
 * A workspace with one tab shows no tab strip, so the heading carries what
 * that lone tab offered: its label, right-click menu and, for a chat, the
 * session-history chevron beside the title.
 */
export function TitleBarHeading({
  workspace,
  projectName,
}: {
  workspace: WorkspaceSnapshot;
  projectName: string | null;
}) {
  const soleTab = workspace.tabs.length === 1 ? workspace.tabs[0] : null;
  const rename = useTabRename();
  const soleSurface = soleTab?.surface_id
    ? workspace.surfaces.find((s) => s.surface_id === soleTab.surface_id)
    : undefined;
  const soleChat =
    soleSurface && soleSurface.root.kind === "agent_chat"
      ? (soleSurface.root as AgentChatPaneNode)
      : null;

  const heading = (
    <div
      data-testid="titlebar-heading"
      className="flex min-w-0 items-center gap-2.5 text-body-sm"
    >
      {projectName && (
        <>
          <span className="max-w-48 shrink-0 truncate text-subtle-foreground">
            {projectName}
          </span>
          <span aria-hidden className="shrink-0 text-line-strong">
            /
          </span>
        </>
      )}
      <h1
        className="min-w-15 truncate text-body font-semibold text-foreground"
        title={workspace.title}
      >
        {workspace.title}
      </h1>
      {soleTab && (
        <div data-tab-id={soleTab.tab_id} className="flex min-w-0 items-center gap-1">
          {rename.renaming ? (
            <TabTitleInput
              workspaceId={workspace.workspace_id}
              tabId={soleTab.tab_id}
              title={soleTab.title}
              onDone={rename.stop}
            />
          ) : (
            <button
              type="button"
              className="min-w-0 max-w-32.5 truncate rounded-control px-1 text-label text-muted-foreground hover:bg-sel hover:text-foreground"
              onClick={rename.start}
              aria-label={`Rename tab ${soleTab.title}`}
              title={soleTab.title}
            >
              {soleTab.title}
            </button>
          )}
          {soleTab.kind === "editor" && <EditorDirtyDot tabId={soleTab.tab_id} />}
        </div>
      )}
    </div>
  );

  if (!soleTab) return heading;

  return (
    <div className="flex min-w-0 items-center gap-1">
      <TabContextMenu workspace={workspace} tabId={soleTab.tab_id} onRename={rename.start}>
        {heading}
      </TabContextMenu>
      {soleChat && (
        <ChatHistoryMenu
          workspace={workspace}
          pane={soleChat}
          trigger={(open) => (
            <button
              type="button"
              aria-label="Chat history"
              title="Chat history"
              data-testid="titlebar-chat-tab-trigger"
              className={cn(
                "flex size-6 shrink-0 items-center justify-center",
                BAND_CONTROL_RADIUS,
                "transition-colors duration-100 hover:bg-sel",
                open && BAND_ACTIVE_FILL,
              )}
            >
              <HistoryChevron open={open} />
            </button>
          )}
        />
      )}
    </div>
  );
}
