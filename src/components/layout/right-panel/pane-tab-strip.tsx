/**
 * The deck's tab row: plain text tabs with a soft fill on the selected one,
 * an "Open tabs" list while some are scrolled out of view, the `+` menu,
 * and in legacy chrome the panel's own expand and close controls. The
 * active pane's controls live in that pane's own bar below this row (see
 * `pane-bar.tsx`), so the row never has to fold anything away.
 *
 * **In GUI chrome this row *is* the titlebar band** (`inTitlebar`): flush
 * with the window's top edge and right-padded to clear the fixed top-right
 * cluster and the native window buttons (see `src/lib/titlebar-geometry.ts`).
 * With legacy chrome the in-flow bar above it already spent that space, so
 * the row starts at the top of the panel and keeps the panel controls.
 *
 * **Overflow.** Every file opened from the tree is another tab, and a busy
 * thread adds Tasks, Orchestration and Subagents on top of the defaults.
 * The row never wraps: it scrolls sideways (a plain vertical wheel pans it)
 * with a soft fade on whichever edge is clipped, and while any tab is out of
 * view a chevron lists them all. The active tab is kept in view when it is
 * picked and when the panel narrows. A row too narrow to show even the
 * active tab beside that chevron (a narrow panel under the titlebar
 * cluster) turns the active tab and the chevron into one button, whose list
 * also carries the `+` entries. Tabs reorder by drag, the same gesture as
 * the titlebar tabs.
 *
 * **Closing.** A tab's × sits over its trailing edge and shows on hover or
 * keyboard focus (always, on touch), so it never shifts its neighbours.
 * Middle-click and the right-click menu close too, including in bulk.
 */
import {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type ReactNode,
} from "react";
import {
  ChevronDown,
  ChevronsLeftRight,
  PanelRight,
  Plus,
  Search,
  X,
} from "lucide-react";

import { isRemoteClient } from "@/components/remote/is-remote-client";
import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuGroup,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuShortcut,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { MENU_ROW, MENU_ROW_META, MENU_SECTION_LABEL } from "@/components/ui/menu-chrome";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { Kbd } from "@/components/ui/kbd";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { PanelHeader } from "@/components/ui/panel-header";
import { useTitlebarActionsWidth } from "@/contrib/react/titlebar-actions";
import { useRootFontPx } from "@/hooks/use-root-font-px";
import { useTabReorder, type PillReorderHandlers } from "@/lib/tab-reorder";
import { topRightReserve } from "@/lib/titlebar-geometry";
import { cn } from "@/lib/utils";
import { useHorizontalWheelScroll } from "@/lib/wheel";
import {
  selectShowResourceMonitor,
  useSyncedSettingsStore,
} from "@/stores/synced-settings-store";
import type { RightPanelTab } from "@/stores/ui-store";

import { TabDropIndicator } from "../tab-drop-indicator";
import { middleClickCloseProps } from "../tab-strip-actions";
import { PaneActionButton } from "./pane-actions";
import { isPluginPane } from "./pane-registry";
import type { SurfaceAction } from "./surface-actions";

export interface DeckTab {
  id: RightPanelTab;
  label: string;
  /** Who contributed the pane, for panes that are not CodeMux's own (a
   *  plugin's name). Named in the tooltip and the accessible name, so a
   *  plugin pane titled "Changes" never passes for the core pane. */
  attribution?: string;
  /** What the pane has to say at a glance: a count ("12", "3/4") or a
   *  status symbol (Review's checks). */
  badge?: ReactNode;
  /** A count the person is being asked to deal with (a failed subagent):
   *  drawn with the Needs you symbol and colour, active or not. */
  badgeTone?: "attention";
  testId?: string;
}

function tabName(tab: DeckTab): string {
  return tab.attribution ? `${tab.label} — ${tab.attribution}` : tab.label;
}

function TabBadge({ tab }: { tab: DeckTab }) {
  if (tab.badge == null) return null;
  const attention = tab.badgeTone === "attention";
  return (
    <span
      data-tab-badge
      className={cn(
        // A row, not a run of inline text: a badge can be a count plus a
        // status symbol (Review), which must sit beside the count.
        "inline-flex items-center gap-1 text-label font-normal tabular-nums",
        attention ? "font-semibold text-needs-you" : "text-subtle-foreground",
      )}
    >
      {attention && <StatusSymbol status="needs-you" size="sm" labelled={false} />}
      {tab.badge}
    </span>
  );
}

function DeckTabChip({
  tab,
  active,
  dragging,
  reorderProps,
  onSelect,
  onClose,
}: {
  tab: DeckTab;
  active: boolean;
  dragging: boolean;
  reorderProps: PillReorderHandlers;
  onSelect: () => void;
  onClose: () => void;
}) {
  const name = tabName(tab);
  return (
    <div
      {...reorderProps}
      data-testid={tab.testId}
      data-state={active ? "active" : "inactive"}
      {...middleClickCloseProps(onClose)}
      className={cn(
        "group/tab relative flex h-7 shrink-0 items-center rounded-sm",
        "transition-colors duration-100",
        active
          ? "bg-sel font-semibold text-foreground"
          : "font-medium text-muted-foreground hover:bg-sel hover:text-foreground",
        dragging && "opacity-40",
      )}
    >
      <button
        type="button"
        onClick={onSelect}
        aria-pressed={active}
        aria-label={tab.attribution ? name : undefined}
        // The full name on hover, for labels the cap below truncates.
        title={name}
        // The right padding is the close button's own area: it appears on
        // hover, and must never sit over the label it would then close.
        className="flex h-full min-w-0 items-center gap-1.5 whitespace-nowrap pr-6 pl-2 text-body-sm"
      >
        <span className="min-w-0 max-w-[140px] truncate">{tab.label}</span>
        <TabBadge tab={tab} />
      </button>
      <button
        type="button"
        data-no-drag
        aria-label={`Close ${tab.label}`}
        onClick={(event) => {
          event.stopPropagation();
          onClose();
        }}
        className={cn(
          "absolute top-1/2 right-1 flex size-5 -translate-y-1/2 items-center justify-center rounded-sm bg-sel",
          "text-muted-foreground transition-opacity duration-100 hover:text-foreground",
          "pointer-events-none opacity-0 group-hover/tab:pointer-events-auto group-hover/tab:opacity-100",
          "focus-visible:pointer-events-auto focus-visible:opacity-100 pointer-coarse:pointer-events-auto pointer-coarse:opacity-100",
        )}
      >
        <X className="size-3" />
      </button>
    </div>
  );
}

/**
 * Every open tab as a vertical list, for a row too narrow to show them all.
 * The strip itself still scrolls; this is the way to reach a tab that sits
 * behind the fade without panning for it. Arrow keys move between rows.
 */
function OverflowTabList({
  tabs,
  activeTab,
  onSelect,
}: {
  tabs: DeckTab[];
  activeTab: RightPanelTab | null;
  onSelect: (id: RightPanelTab) => void;
}) {
  return (
    <div
      role="group"
      aria-label="Open tabs"
      data-testid="right-panel-tab-list"
      className="flex min-w-[220px] flex-col gap-px"
    >
      {tabs.map((tab) => {
        const active = tab.id === activeTab;
        return (
          <button
            key={tab.id}
            type="button"
            data-overflow-tab={tab.id}
            aria-current={active ? "true" : undefined}
            aria-label={tab.attribution ? tabName(tab) : undefined}
            title={tabName(tab)}
            onClick={() => onSelect(tab.id)}
            className={cn(
              "flex h-7.5 items-center gap-2.5 rounded-sm px-2 text-left text-body-sm outline-hidden",
              "transition-colors duration-100 hover:bg-sel focus-visible:bg-sel",
              active ? "bg-sel font-semibold text-foreground" : "text-foreground",
            )}
          >
            <span className="min-w-0 max-w-[220px] flex-1 truncate">
              {tab.label}
            </span>
            <TabBadge tab={tab} />
          </button>
        );
      })}
    </div>
  );
}

/** Up/Down/Home/End between the rows of an {@link OverflowTabList}. */
function moveTabListFocus(
  event: React.KeyboardEvent<HTMLElement>,
  container: HTMLElement | null,
) {
  if (event.defaultPrevented || !container) return;
  const rows = [
    ...container.querySelectorAll<HTMLButtonElement>("[data-overflow-tab]"),
  ];
  if (rows.length === 0) return;
  const at = rows.indexOf(document.activeElement as HTMLButtonElement);
  const next =
    event.key === "ArrowDown"
      ? at < 0
        ? 0
        : Math.min(at + 1, rows.length - 1)
      : event.key === "ArrowUp"
        ? at < 0
          ? rows.length - 1
          : Math.max(at - 1, 0)
        : event.key === "Home"
          ? 0
          : event.key === "End"
            ? rows.length - 1
            : null;
  if (next === null) return;
  event.preventDefault();
  rows[next].focus();
}

/**
 * The chevron that lists every open tab while some are out of view. In a
 * row too narrow to show even the active tab beside it, the active tab and
 * the chevron become one button (`activeTabTrigger`).
 */
function OpenTabsMenu({
  tabs,
  activeTab,
  onSelect,
  activeTabTrigger,
  openPane,
}: {
  tabs: DeckTab[];
  activeTab: RightPanelTab | null;
  onSelect: (id: RightPanelTab) => void;
  activeTabTrigger?: DeckTab;
  /** The `+` menu's entries, listed under the tabs when the row has no
   *  room for the `+` itself. */
  openPane?: { surfaces: SurfaceAction[]; onOpenFile: () => void; openFileKeys: string };
}) {
  const [open, setOpen] = useState(false);
  const openedByPointer = useRef(false);
  const contentRef = useRef<HTMLDivElement>(null);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        {activeTabTrigger ? (
          <button
            type="button"
            aria-label={`${tabName(activeTabTrigger)} (current tab). Open tabs`}
            title={tabName(activeTabTrigger)}
            data-testid="right-panel-tabs-collapsed"
            onPointerDown={() => {
              openedByPointer.current = true;
            }}
            onKeyDown={() => {
              openedByPointer.current = false;
            }}
            className={cn(
              "flex h-7 min-w-0 shrink items-center gap-1.5 rounded-sm bg-sel pr-1.5 pl-2",
              "whitespace-nowrap text-body-sm font-semibold text-foreground",
            )}
          >
            <span className="min-w-0 truncate">{activeTabTrigger.label}</span>
            <TabBadge tab={activeTabTrigger} />
            <ChevronDown className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          </button>
        ) : (
          <button
            type="button"
            aria-label="Open tabs"
            title="Open tabs"
            data-testid="right-panel-tabs-overflow"
            onPointerDown={() => {
              openedByPointer.current = true;
            }}
            onKeyDown={() => {
              openedByPointer.current = false;
            }}
            className={cn(
              "flex size-6.5 shrink-0 items-center justify-center rounded-sm",
              "text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground",
              "data-[state=open]:bg-sel data-[state=open]:text-foreground",
            )}
          >
            <ChevronDown className="size-3.5" />
          </button>
        )}
      </PopoverTrigger>
      <PopoverContent
        align={activeTabTrigger ? "start" : "end"}
        aria-label="Open tabs"
        data-testid="right-panel-tabs-overflow-popover"
        ref={contentRef}
        tabIndex={-1}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          if (openedByPointer.current) {
            contentRef.current?.focus();
            return;
          }
          const content = contentRef.current;
          (
            content?.querySelector<HTMLElement>('[aria-current="true"]') ??
            content?.querySelector<HTMLElement>("[data-overflow-tab]")
          )?.focus();
        }}
        onKeyDown={(event) => moveTabListFocus(event, contentRef.current)}
        className="thin-scrollbar flex max-h-(--radix-popover-content-available-height) w-auto max-w-(--radix-popover-content-available-width) flex-col overflow-y-auto p-1.5"
      >
        <OverflowTabList
          tabs={tabs}
          activeTab={activeTab}
          onSelect={(id) => {
            onSelect(id);
            setOpen(false);
          }}
        />
        {openPane && (
          <div role="group" aria-label="Open pane" className="mt-1.5 flex flex-col gap-px">
            <span className={cn(MENU_SECTION_LABEL, "px-2 py-1")}>Open pane</span>
            {[
              ...openPane.surfaces.map((surface) => ({
                id: surface.id,
                label: surface.label,
                icon: surface.icon,
                onOpen: surface.onOpen,
                keys: "",
                // A plugin pane is named with its plugin, as in the + menu.
                attribution: isPluginPane(surface.id) ? surface.description : "",
              })),
              {
                id: "open-file",
                label: "Open file…",
                icon: Search,
                onOpen: openPane.onOpenFile,
                keys: openPane.openFileKeys,
                attribution: "",
              },
            ].map((row) => (
              <button
                key={row.id}
                type="button"
                data-overflow-tab={row.id}
                aria-label={row.attribution ? `${row.label} — ${row.attribution}` : undefined}
                onClick={() => {
                  setOpen(false);
                  row.onOpen();
                }}
                className={cn(
                  "flex h-7.5 items-center gap-2.5 rounded-sm px-2 text-left text-body-sm text-foreground outline-hidden",
                  "transition-colors duration-100 hover:bg-sel focus-visible:bg-sel",
                  "[&_svg]:size-3.5 [&_svg]:shrink-0 [&_svg]:text-muted-foreground",
                )}
              >
                <row.icon aria-hidden />
                <span className="min-w-0 flex-1 truncate">{row.label}</span>
                {row.attribution && (
                  <span className={cn(MENU_ROW_META, "min-w-0 truncate")}>{row.attribution}</span>
                )}
                {row.keys && <Kbd>{row.keys}</Kbd>}
              </button>
            ))}
          </div>
        )}
      </PopoverContent>
    </Popover>
  );
}

/** Width of the edge fade that marks clipped tabs. */
const EDGE_FADE_PX = 16;

/** Tracks which edges of the tab scroller have tabs hidden behind them. */
function useEdgeFade(
  scrollerRef: React.RefObject<HTMLDivElement | null>,
  contentRef: React.RefObject<HTMLDivElement | null>,
) {
  const [edges, setEdges] = useState({ start: false, end: false });

  const measure = useCallback(() => {
    const el = scrollerRef.current;
    if (!el) return;
    const start = el.scrollLeft > 1;
    const end = el.scrollWidth - el.clientWidth - el.scrollLeft > 1;
    setEdges((prev) =>
      prev.start === start && prev.end === end ? prev : { start, end },
    );
  }, [scrollerRef]);

  useLayoutEffect(() => {
    const el = scrollerRef.current;
    if (!el) return;
    measure();
    el.addEventListener("scroll", measure, { passive: true });
    let observer: ResizeObserver | null = null;
    if (typeof ResizeObserver !== "undefined") {
      observer = new ResizeObserver(measure);
      observer.observe(el);
      if (contentRef.current) observer.observe(contentRef.current);
    }
    return () => {
      el.removeEventListener("scroll", measure);
      observer?.disconnect();
    };
  }, [contentRef, measure, scrollerRef]);

  return edges;
}

function edgeMask(edges: { start: boolean; end: boolean }): string | undefined {
  if (!edges.start && !edges.end) return undefined;
  const from = edges.start ? `transparent, black ${EDGE_FADE_PX}px` : "black";
  const to = edges.end
    ? `black calc(100% - ${EDGE_FADE_PX}px), transparent`
    : "black";
  return `linear-gradient(to right, ${from}, ${to})`;
}

/** Room a scrolling row keeps beside the active tab, so it still reads as
 *  a row of tabs rather than one tab and a sliver. */
const MIN_PEEK_REM = 2.5;
/** The Open tabs chevron and the `+` (`size-6.5`). */
const CHEVRON_REM = 1.625;
/** The drag gap's floor (`min-w-4`). */
const DRAG_GAP_REM = 1;

/** Header children that take the tabs' slot; everything else is fixed.
 *  The `+` folds into the collapsed button's list, so it is budgeted at
 *  its own size whether or not it is drawn. */
const TAB_SLOT_IDS = new Set([
  "right-panel-tabs-scroll",
  "right-panel-tabs-overflow",
  "right-panel-tabs-collapsed-slot",
  "right-panel-add-pane",
]);

/**
 * Whether the row is too narrow to show the active tab in full beside the
 * Open tabs chevron (in GUI chrome the titlebar cluster takes most of a
 * narrow panel's band). Then the active tab and the chevron become one
 * button that lists every tab.
 *
 * Every input is measured independently of the answer: the header's inner
 * width, the fixed controls, and the tab run, which stays laid out (out of
 * view) while the row is collapsed. So the two layouts can never flip each
 * other back and forth.
 */
function useCollapsedRow(
  headerRef: React.RefObject<HTMLElement | null>,
  contentRef: React.RefObject<HTMLDivElement | null>,
  remPx: number,
  deps: readonly unknown[],
) {
  const [collapsed, setCollapsed] = useState(false);

  const measure = useCallback(() => {
    const header = headerRef.current;
    const content = contentRef.current;
    // Not laid out (a hidden panel, or jsdom): nothing to fit.
    if (!header || !content || header.clientWidth === 0) {
      setCollapsed(false);
      return;
    }
    const style = getComputedStyle(header);
    const gap = parseFloat(style.columnGap) || 0;
    let fixed = CHEVRON_REM * remPx + gap;
    for (const kid of Array.from(header.children) as HTMLElement[]) {
      const id = kid.dataset?.testid ?? "";
      if (TAB_SLOT_IDS.has(id)) continue;
      fixed +=
        (id === "right-panel-drag-gap" ? DRAG_GAP_REM * remPx : kid.offsetWidth) + gap;
    }
    const room =
      header.clientWidth -
      (parseFloat(style.paddingLeft) || 0) -
      (parseFloat(style.paddingRight) || 0) -
      fixed;
    const run = content.scrollWidth;
    const active =
      content.querySelector<HTMLElement>('[data-state="active"]')?.getBoundingClientRect()
        .width ?? 0;
    const next =
      run > room && room - (CHEVRON_REM * remPx + gap) < active + MIN_PEEK_REM * remPx;
    setCollapsed((prev) => (prev === next ? prev : next));
  }, [contentRef, headerRef, remPx]);

  useLayoutEffect(() => {
    measure();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [measure, ...deps]);

  useLayoutEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    if (headerRef.current) observer.observe(headerRef.current);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => observer.disconnect();
  }, [contentRef, headerRef, measure]);

  return collapsed;
}

export interface PaneTabStripProps {
  tabs: DeckTab[];
  activeTab: RightPanelTab | null;
  onSelect: (id: RightPanelTab) => void;
  onClose: (id: RightPanelTab) => void;
  /** Close several tabs at once (the tab context menu). `focus` is the tab
   *  to land on if the active one is among them; `null` for the picker. */
  onCloseMany: (ids: RightPanelTab[], focus: RightPanelTab | null) => void;
  /** Drag-to-reorder landed: the strip's full new order. */
  onReorder: (ids: RightPanelTab[]) => void;
  /**
   * Everything the panel can open, in registry order — the *same* array
   * that drives the empty-state picker (`pane-picker.tsx`).
   */
  surfaces: SurfaceAction[];
  onOpenFile: () => void;
  /** Resolved binding for the file-search action, shown next to "Open file…". */
  openFileKeys: string;
  /**
   * The row is the window's titlebar band (GUI chrome): flush with the top
   * edge, right-padded to clear the fixed panel cluster and the native
   * window buttons, and it hands the panel-level controls to that cluster
   * instead of drawing them itself.
   */
  inTitlebar: boolean;
  /** Panel-level controls, rendered here only in legacy chrome. */
  onToggleExpand: () => void;
  expanded: boolean;
  onCollapsePanel: () => void;
  className?: string;
}

export const PaneTabStrip = memo(function PaneTabStrip({
  tabs,
  activeTab,
  onSelect,
  onClose,
  onCloseMany,
  onReorder,
  surfaces,
  onOpenFile,
  openFileKeys,
  inTitlebar,
  onToggleExpand,
  expanded,
  onCollapsePanel,
  className,
}: PaneTabStripProps) {
  const remoteClient = isRemoteClient();
  const remPx = useRootFontPx();
  const monitor = useSyncedSettingsStore(selectShowResourceMonitor);
  const pluginWidth = useTitlebarActionsWidth();
  const reserve = inTitlebar
    ? topRightReserve(remoteClient, { panelOpen: true, monitor, remPx }) + pluginWidth
    : 0;
  const coreSurfaces = surfaces.filter((surface) => !isPluginPane(surface.id));
  const pluginSurfaces = surfaces.filter((surface) => isPluginPane(surface.id));

  const tabIds = tabs.map((tab) => tab.id);
  const { containerRef, dragTabId, dropIndicatorLeft, getPillProps } =
    useTabReorder<HTMLDivElement>(tabIds, onReorder as (ids: string[]) => void);

  // A plain vertical wheel pans the strip once it overflows. `overflow-x:
  // auto` only answers to native horizontal input on its own. See
  // `@/lib/wheel`. The scroller is also the reorder hook's measurement
  // container, so both share one ref.
  const attachWheelScroll = useHorizontalWheelScroll<HTMLDivElement>();
  const setScrollerNode = useCallback(
    (node: HTMLDivElement | null) => {
      containerRef.current = node;
      attachWheelScroll(node);
    },
    [attachWheelScroll, containerRef],
  );
  const contentRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLElement>(null);
  const edges = useEdgeFade(containerRef, contentRef);
  const mask = edgeMask(edges);
  const tabsOverflow = edges.start || edges.end;
  const collapsed = useCollapsedRow(headerRef, contentRef, remPx, [
    tabs,
    activeTab,
    reserve,
    inTitlebar,
  ]);
  const activeIndex = tabs.findIndex((tab) => tab.id === activeTab);
  const collapsedTab = collapsed && activeIndex >= 0 ? tabs[activeIndex] : null;

  // The active tab must never be the clipped one: not when it is picked
  // (from the strip or the tab list, where it may already be active but
  // scrolled away), and not when the panel narrows under it.
  const revealTab = useCallback(
    (id: RightPanelTab | null) => {
      if (id == null) return;
      containerRef.current
        ?.querySelector<HTMLElement>(`[data-tab-id="${CSS.escape(id)}"]`)
        ?.scrollIntoView?.({ block: "nearest", inline: "nearest" });
    },
    [containerRef],
  );
  useEffect(() => revealTab(activeTab), [activeTab, revealTab]);
  useLayoutEffect(() => {
    const scroller = containerRef.current;
    if (!scroller || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => revealTab(activeTab));
    observer.observe(scroller);
    return () => observer.disconnect();
  }, [activeTab, containerRef, revealTab]);

  const tabMenu = (tab: DeckTab, index: number) => (
    <ContextMenuContent>
      <ContextMenuItem onClick={() => onClose(tab.id)}>Close tab</ContextMenuItem>
      <ContextMenuItem
        disabled={tabs.length <= 1}
        onClick={() =>
          onCloseMany(
            tabIds.filter((id) => id !== tab.id),
            tab.id,
          )
        }
      >
        Close other tabs
      </ContextMenuItem>
      <ContextMenuItem
        disabled={index >= tabs.length - 1}
        onClick={() => onCloseMany(tabIds.slice(index + 1), tab.id)}
      >
        Close tabs to the right
      </ContextMenuItem>
      <ContextMenuSeparator />
      <ContextMenuItem onClick={() => onCloseMany(tabIds, null)}>
        Close all tabs
      </ContextMenuItem>
    </ContextMenuContent>
  );

  const openPaneMenu = (
    <DropdownMenu>
      <DropdownMenuTrigger asChild>
        <button
          type="button"
          aria-label="Open pane"
          title="Open pane"
          data-testid="right-panel-add-pane"
          className={cn(
            "flex size-6.5 shrink-0 items-center justify-center rounded-sm",
            "text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground",
            "data-[state=open]:bg-sel data-[state=open]:text-foreground",
          )}
        >
          <Plus className="size-3.5" />
        </button>
      </DropdownMenuTrigger>
      <DropdownMenuContent align="start" className="w-auto min-w-[216px]">
        <DropdownMenuGroup>
          <DropdownMenuLabel className={MENU_SECTION_LABEL}>Open pane</DropdownMenuLabel>
          {/* Same `surfaces` array the empty-panel picker renders, including
              Terminal, which is a *workspace* pane and routes to the action
              the main tab strip's "+" uses. */}
          {coreSurfaces.map((surface) => (
            <DropdownMenuItem
              key={surface.id}
              className={MENU_ROW}
              onClick={surface.onOpen}
            >
              <surface.icon />
              {surface.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuGroup>
        {/* Plugin panes get their own group, each attributed to its plugin,
            so none can pass for a core pane. Absent without any. */}
        {pluginSurfaces.length > 0 && (
          <DropdownMenuGroup className="mt-1.5">
            <DropdownMenuLabel className={MENU_SECTION_LABEL}>Plugins</DropdownMenuLabel>
            {pluginSurfaces.map((surface) => (
              <DropdownMenuItem
                key={surface.id}
                aria-label={`${surface.label} — ${surface.description}`}
                className={MENU_ROW}
                onClick={surface.onOpen}
              >
                <surface.icon />
                <span className="min-w-0 truncate">{surface.label}</span>
                <span className={cn(MENU_ROW_META, "min-w-0 truncate pl-2")}>
                  {surface.description}
                </span>
              </DropdownMenuItem>
            ))}
          </DropdownMenuGroup>
        )}
        <DropdownMenuGroup className="mt-1.5">
          <DropdownMenuItem className={MENU_ROW} onClick={onOpenFile}>
            <Search />
            Open file…
            {openFileKeys && (
              <DropdownMenuShortcut>{openFileKeys}</DropdownMenuShortcut>
            )}
          </DropdownMenuItem>
        </DropdownMenuGroup>
      </DropdownMenuContent>
    </DropdownMenu>
  );

  return (
    <PanelHeader
      ref={headerRef}
      variant={inTitlebar ? "floating" : "inline"}
      data-testid="right-panel-tabs-header"
      data-in-titlebar={inTitlebar ? "true" : undefined}
      data-collapsed={collapsedTab ? "true" : undefined}
      className={cn("relative gap-0.5 bg-transparent px-2.5", className)}
      style={inTitlebar ? { paddingRight: `${reserve}px` } : undefined}
    >
      {/* `scroll-px-4` keeps a tab scrolled into view clear of the fade.
          Collapsed, the run stays laid out but out of view and out of the
          accessibility tree, so the row can tell when it fits again. */}
      <div
        ref={setScrollerNode}
        data-testid="right-panel-tabs-scroll"
        aria-hidden={collapsedTab ? true : undefined}
        className={cn(
          "no-scrollbar relative flex min-w-0 scroll-px-4 items-center overflow-x-auto",
          collapsedTab && "invisible absolute left-0 w-0",
        )}
        style={mask && !collapsedTab ? { maskImage: mask, WebkitMaskImage: mask } : undefined}
      >
        <div
          ref={contentRef}
          data-testid="right-panel-tabs-content"
          className="flex w-max shrink-0 items-center gap-0.5"
        >
          {tabs.map((tab, index) => (
            <ContextMenu key={tab.id}>
              {/* A wrapper, so the chip's own pointer handlers (reorder)
                  don't have to be merged with the menu trigger's. */}
              <ContextMenuTrigger asChild>
                <div className="flex shrink-0">
                  <DeckTabChip
                    tab={tab}
                    active={tab.id === activeTab}
                    dragging={dragTabId === tab.id}
                    reorderProps={getPillProps(tab.id)}
                    onSelect={() => onSelect(tab.id)}
                    onClose={() => onClose(tab.id)}
                  />
                </div>
              </ContextMenuTrigger>
              {tabMenu(tab, index)}
            </ContextMenu>
          ))}
        </div>
        {dragTabId && dropIndicatorLeft !== null && (
          <TabDropIndicator left={dropIndicatorLeft} />
        )}
      </div>

      {collapsedTab ? (
        <ContextMenu>
          <ContextMenuTrigger asChild>
            <div
              data-testid="right-panel-tabs-collapsed-slot"
              className="flex min-w-0"
              {...middleClickCloseProps(() => onClose(collapsedTab.id))}
            >
              <OpenTabsMenu
                tabs={tabs}
                activeTab={activeTab}
                activeTabTrigger={collapsedTab}
                onSelect={onSelect}
                openPane={{ surfaces, onOpenFile, openFileKeys }}
              />
            </div>
          </ContextMenuTrigger>
          {tabMenu(collapsedTab, activeIndex)}
        </ContextMenu>
      ) : (
        tabsOverflow && (
          <OpenTabsMenu
            tabs={tabs}
            activeTab={activeTab}
            onSelect={(id) => {
              onSelect(id);
              revealTab(id);
            }}
          />
        )
      )}
      {!collapsedTab && openPaneMenu}

      {/* The rest of the row. While it sits in the window band it is also
          the panel's drag surface: the titlebar's own drag layer stops at
          the panel's left edge so it can't swallow these controls. Desktop
          only: `data-tauri-drag-region` does nothing in a browser. */}
      <div
        data-testid="right-panel-drag-gap"
        data-tauri-drag-region={inTitlebar && !remoteClient ? true : undefined}
        className={cn("flex-1 self-stretch", collapsedTab ? "min-w-2" : "min-w-4")}
      />

      {!inTitlebar && (
        <>
          <PaneActionButton
            label={expanded ? "Restore panel width" : "Expand panel"}
            icon={ChevronsLeftRight}
            onClick={onToggleExpand}
            active={expanded}
          />
          <PaneActionButton
            label="Close panel"
            icon={PanelRight}
            onClick={onCollapsePanel}
            active
          />
        </>
      )}
    </PanelHeader>
  );
});

