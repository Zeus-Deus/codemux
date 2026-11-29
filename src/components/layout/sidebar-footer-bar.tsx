import { useState, useEffect, useRef } from "react";
import { getVersion } from "@tauri-apps/api/app";
import { openUrl } from "@tauri-apps/plugin-opener";
import {
  DndContext,
  PointerSensor,
  closestCenter,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  horizontalListSortingStrategy,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useSidebar } from "@/components/ui/sidebar";
import { Button } from "@/components/ui/button";
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Settings,
  Search,
  Keyboard,
  BookOpen,
  Bug,
  SlidersHorizontal,
  RotateCcw,
  MoreHorizontal,
  LogOut,
  ExternalLink,
  ArrowLeft,
} from "lucide-react";
import { useUIStore } from "@/stores/ui-store";
import { selectUtilityPage } from "@/lib/utility-pages";
import { useAuthStore } from "@/stores/auth-store";
import { useUpdateStatusStore } from "@/stores/update-status-store";
import { manualUpdateCommand, releasePageUrl } from "@/lib/update-release";
import { cn } from "@/lib/utils";
import {
  MENU_ROW,
  MENU_ROW_META,
  MENU_SEPARATOR,
  MenuKeycap,
} from "@/components/ui/menu-chrome";
import { Eyebrow } from "@/components/ui/eyebrow";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { SidebarPortsPopover } from "./sidebar-ports-popover";
import { SidebarPullRequestsButton } from "./sidebar-pr-button";
import { SidebarDevicesButton } from "./sidebar-devices-button";

import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import {
  FOOTER_ICONS,
  getFooterAction,
  isFooterActionAvailable,
} from "@/lib/footer-actions";
import {
  useFooterPinsStore,
  type FooterPin,
} from "@/stores/footer-pins-store";
import type { FooterActionId } from "@/lib/footer-actions";
import { CustomizeFooterDialog } from "./customize-footer-dialog";
import { useFooterAvailability } from "./footer-availability";

/** One footer icon (32px) plus the gap after it, for working out how many fit. */
const FOOTER_SLOT = 36;

/**
 * The menu's bottom strip: which build is running, and whether it is the
 * current one. It replaced a disabled "Codemux v0.0.0" menu item — a version
 * string is a fact about the app, not an action, and rendering it as a dead
 * row meant the one row users tried to click was the one that could never do
 * anything. Flush to the container's bottom corners so it reads as chrome.
 */
function AppMenuFooter({ version }: { version: string | null }) {
  const state = useUpdateStatusStore((s) => s.state);
  const published = useUpdateStatusStore((s) => s.published);
  const updateVersion = useUpdateStatusStore((s) => s.updateVersion);
  const isRemote = useUpdateStatusStore((s) => s.isRemote);
  const canAutoUpdate = useUpdateStatusStore((s) => s.canAutoUpdate);
  const packageFormat = useUpdateStatusStore((s) => s.packageFormat);
  const errorMessage = useUpdateStatusStore((s) => s.errorMessage);
  const startDownload = useUpdateStatusStore((s) => s.startDownload);
  const installAndRestart = useUpdateStatusStore((s) => s.installAndRestart);
  const retry = useUpdateStatusStore((s) => s.retry);
  const requestDesktopUpdate = useUpdateStatusStore(
    (s) => s.requestDesktopUpdate,
  );

  // Copy stays short enough to sit on one line beside the version: the strip
  // is a status readout, not the update flow — the toast owns that.
  let label = "Up to date";
  let tone = "text-ok";
  let action: (() => void) | null = null;
  let title = updateVersion ? `Version ${updateVersion}` : undefined;
  if (state === "checking") {
    label = "Checking…";
    tone = "text-muted-foreground";
  } else if (state === "update-available") {
    // The remote client has no updater plugin, so `startDownload` there is a
    // no-op; its only route is asking the desktop to update itself, exactly as
    // the toast's "Update & restart desktop" button does. A package-manager
    // install cannot be replaced in place either, so it opens the release
    // page, as the toast does.
    label = isRemote ? "Update desktop" : "Update available";
    tone = "font-medium text-foreground";
    if (isRemote) {
      action = requestDesktopUpdate;
    } else if (canAutoUpdate) {
      action = startDownload;
    } else {
      action = () => void openUrl(releasePageUrl(updateVersion));
      const command = manualUpdateCommand(packageFormat);
      title = `Version ${updateVersion}. ${
        command ? `Run: ${command}` : "Update with your package manager"
      }`;
    }
  } else if (state === "downloading") {
    label = "Downloading…";
    tone = "text-muted-foreground";
  } else if (state === "ready") {
    label = "Restart to update";
    tone = "font-medium text-foreground";
    action = installAndRestart;
  } else if (state === "error") {
    // The strip has room for the action, not the reason; the reason rides in
    // the tooltip and in full on the toast.
    label = "Retry update";
    tone = "text-bad";
    action = retry;
    title = `Update failed${errorMessage ? `: ${errorMessage}` : ""}`;
  }

  // Up to date and a failed update are states, so they carry the status
  // symbol; the rest are actions or progress and read as words alone.
  const symbol =
    state === "error" ? "failed" : state === "update-available" || state === "ready" || state === "checking" || state === "downloading" ? null : "done";
  const status = (
    <>
      {symbol && <StatusSymbol status={symbol} size="sm" labelled={false} />}
      {label}
    </>
  );

  return (
    <div className="mt-1 flex h-8 items-center gap-2 px-2">
      <span className="min-w-0 truncate font-mono text-caption text-subtle-foreground">
        Codemux {version ? `v${version}` : ""}
      </span>
      <span className="flex-1" />
      {/* No checker has published yet (the first check is still pending, or
          this is a dev build where it never runs). The version alone is still
          a fact; "Up to date" would be a claim nothing has verified. */}
      {!published ? null : action ? (
        <button
          type="button"
          onClick={action}
          title={title}
          className={cn(
            // `tone` is a fixed status colour, so hover has to *deepen* it on
            // a light rail and *lift* it on a dark one — a single
            // `brightness-125` washes the label out to nothing on white.
            "flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-sm px-1 text-label underline-offset-2 transition-colors duration-150 hover:underline",
            tone,
          )}
        >
          {status}
        </button>
      ) : (
        <span className={cn("flex shrink-0 items-center gap-1.5 whitespace-nowrap text-label", tone)}>
          {status}
        </span>
      )}
    </div>
  );
}

function AppMenu({
  tooltipSide = "top",
  onCustomize,
}: {
  tooltipSide?: "top" | "right";
  onCustomize: () => void;
}) {
  const setShowSettings = useUIStore((s) => s.setShowSettings);
  const toggleCommandPalette = useUIStore((s) => s.toggleCommandPalette);
  const accountName = useAuthStore(
    (s) => s.user?.name ?? s.user?.email ?? null,
  );
  const [version, setVersion] = useState<string | null>(null);

  useEffect(() => {
    getVersion().then(setVersion);
  }, []);

  return (
    <DropdownMenu>
      <Tooltip>
        <TooltipTrigger asChild>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label="Menu"
              className="text-muted-foreground"
            >
              {/* An ellipsis, not a gear: the gear means Settings inside
                  this menu, and this trigger opens a collection of actions. */}
              <MoreHorizontal className="size-4" />
            </Button>
          </DropdownMenuTrigger>
        </TooltipTrigger>
        <TooltipContent side={tooltipSide}>
          Menu
        </TooltipContent>
      </Tooltip>
      {/* Bottom padding is zero so the version/update strip can sit flush in
          the container's bottom corners. */}
      <DropdownMenuContent side="top" align="start" className="w-auto min-w-[252px] max-w-[320px]">
        <DropdownMenuItem
          className={MENU_ROW}
          onClick={() => setShowSettings(true)}
        >
          <Settings />
          <span className="flex-1">Settings</span>
          <MenuKeycap actionId="openSettings" />
        </DropdownMenuItem>
        <DropdownMenuItem className={MENU_ROW} onClick={onCustomize}>
          <SlidersHorizontal />
          <span className="flex-1">Customize footer</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          className={MENU_ROW}
          onClick={() => useFooterPinsStore.getState().reset()}
        >
          <RotateCcw />
          <span className="flex-1">Restore footer defaults</span>
        </DropdownMenuItem>
        <DropdownMenuItem
          className={MENU_ROW}
          onClick={() => toggleCommandPalette()}
        >
          <Search />
          <span className="flex-1">Command palette</span>
          <MenuKeycap actionId="commandPalette" />
        </DropdownMenuItem>
        <DropdownMenuItem
          className={MENU_ROW}
          onClick={() => useUIStore.getState().setShowShortcutsSheet(true)}
        >
          <Keyboard />
          <span className="flex-1">Keyboard shortcuts</span>
          <MenuKeycap actionId="showShortcuts" />
        </DropdownMenuItem>
        <DropdownMenuSeparator className={MENU_SEPARATOR} />
        <DropdownMenuItem
          className={MENU_ROW}
          onClick={() => openUrl("https://docs.codemux.org/installation")}
        >
          <BookOpen />
          <span className="flex-1">Documentation</span>
          <ExternalLink className="ml-auto size-[11px] shrink-0 text-subtle-foreground" />
        </DropdownMenuItem>
        <DropdownMenuItem
          className={MENU_ROW}
          onClick={() =>
            openUrl("https://github.com/Zeus-Deus/codemux/issues/new")
          }
        >
          <Bug />
          <span className="flex-1">Report issue</span>
          <ExternalLink className="ml-auto size-[11px] shrink-0 text-subtle-foreground" />
        </DropdownMenuItem>
        <DropdownMenuSeparator className={MENU_SEPARATOR} />
        <DropdownMenuItem
          className={MENU_ROW}
          onClick={() => useAuthStore.getState().signOut()}
        >
          <LogOut />
          <span className="flex-1 text-muted-foreground">Sign out</span>
          {/* Only shown when the frontend actually knows the account — a
              signed-out or offline install gets no invented name. */}
          {accountName && (
            <span className={cn(MENU_ROW_META, "max-w-[96px] truncate")}>
              {accountName}
            </span>
          )}
        </DropdownMenuItem>
        <AppMenuFooter version={version} />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

function FooterDestination({
  pin,
  labeled = false,
  fullWidth = false,
  tooltipSide,
}: {
  pin: FooterPin;
  labeled?: boolean;
  fullWidth?: boolean;
  tooltipSide: "top" | "right";
}) {
  const setShowAutomations = useUIStore((s) => s.setShowAutomations);
  const setShowSettings = useUIStore((s) => s.setShowSettings);
  const setShowUsage = useUIStore((s) => s.setShowUsage);
  const action = getFooterAction(pin.id)!;
  const Icon = pin.iconId ? FOOTER_ICONS[pin.iconId] : action.icon;
  if (pin.id === "codemux.devices.open")
    return (
      <SidebarDevicesButton
        icon={Icon}
        labeled={labeled}
        tooltipSide={tooltipSide}
      />
    );
  if (pin.id === "codemux.pull-requests.open")
    return (
      <SidebarPullRequestsButton
        icon={Icon}
        labeled={labeled}
        tooltipSide={tooltipSide}
      />
    );
  if (pin.id === "codemux.ports.open")
    return (
      <SidebarPortsPopover
        icon={Icon}
        labeled={labeled}
        tooltipSide={tooltipSide}
      />
    );
  const button = (
    <Button
      variant="ghost"
      size={labeled ? "sm" : "icon"}
      aria-label={action.label}
      className={cn(
        "shrink-0 text-muted-foreground",
        fullWidth && "w-full justify-start",
      )}
      onClick={() =>
        action.section === "usage"
          ? setShowUsage(true)
          : action.section
            ? setShowSettings(true, action.section)
            : setShowAutomations(true)
      }
    >
      <Icon className={labeled ? "size-3.5" : "size-4"} />
      {labeled && action.label}
    </Button>
  );
  // A labelled row already says what it is; only icon-only buttons need the tooltip.
  if (labeled) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side={tooltipSide}>
        {action.label}
      </TooltipContent>
    </Tooltip>
  );
}

/**
 * A footer icon that can be dragged to a new slot. The wrapper is only the
 * drag handle: the 5px activation distance keeps a plain click reaching the
 * inner button, and dnd-kit swallows the click that ends a real drag.
 * `attributes` is not spread so the inner button stays the only focusable,
 * semantic control.
 */
function SortableFooterDestination({
  pin,
  tooltipSide,
}: {
  pin: FooterPin;
  tooltipSide: "top" | "right";
}) {
  const { listeners, setNodeRef, transform, transition, isDragging } =
    useSortable({ id: pin.id });
  return (
    <div
      ref={setNodeRef}
      data-testid={`footer-pin-${pin.id}`}
      style={{
        transform: CSS.Translate.toString(transform),
        transition,
      }}
      {...listeners}
      className={cn(
        "shrink-0 touch-none",
        isDragging && "relative z-10 opacity-60",
      )}
    >
      <FooterDestination pin={pin} tooltipSide={tooltipSide} />
    </div>
  );
}

/**
 * The footer while a utility page is open: one way out, back to the
 * workspace the page opened over. Destinations return once you're back.
 */
function SidebarBackButton({ collapsed }: { collapsed: boolean }) {
  const closeUtilityPages = useUIStore((s) => s.closeUtilityPages);
  const button = (
    <Button
      variant="ghost"
      size={collapsed ? "icon" : "default"}
      aria-label="Back"
      data-testid="sidebar-back"
      className={cn(
        "text-muted-foreground",
        !collapsed && "flex-1 justify-start",
      )}
      onClick={closeUtilityPages}
    >
      <ArrowLeft className="size-4" />
      {!collapsed && "Back"}
    </Button>
  );
  if (!collapsed) return button;
  return (
    <Tooltip>
      <TooltipTrigger asChild>{button}</TooltipTrigger>
      <TooltipContent side="right">
        Back
      </TooltipContent>
    </Tooltip>
  );
}

export function SidebarFooterBar() {
  const { state } = useSidebar();
  const collapsed = state === "collapsed";
  const pageOpen = useUIStore((s) => selectUtilityPage(s) !== null);
  const pins = useFooterPinsStore((s) => s.pins);
  const { agentChatEnabled, hasDevices } = useFooterAvailability();
  const [customizing, setCustomizing] = useState(false);
  const [overflowOpen, setOverflowOpen] = useState(false);
  const container = useRef<HTMLDivElement>(null);
  const [width, setWidth] = useState(300);
  const [height, setHeight] = useState(() => window.innerHeight);
  useEffect(() => {
    const element = container.current;
    if (!element || typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => setWidth(element.clientWidth));
    observer.observe(element);
    const resize = () => setHeight(window.innerHeight);
    window.addEventListener("resize", resize);
    return () => {
      observer.disconnect();
      window.removeEventListener("resize", resize);
    };
  }, []);
  const availablePins = pins.filter((pin) =>
    isFooterActionAvailable(
      getFooterAction(pin.id)!,
      agentChatEnabled,
      hasDevices,
    ),
  );
  // Every destination is an icon, so the row is one uniform strip. Reserve
  // space for the permanent menu, then the overflow trigger if needed.
  const capacity = collapsed
    ? Math.max(1, Math.floor((height * 0.35) / FOOTER_SLOT) - 1)
    : Math.max(0, Math.floor((width - 16 - FOOTER_SLOT) / FOOTER_SLOT));
  const visibleCount =
    availablePins.length > capacity ? Math.max(0, capacity - 1) : capacity;
  const visible = availablePins.slice(0, visibleCount);
  const overflow = availablePins.slice(visibleCount);
  const tooltipSide = collapsed ? "right" : "top";
  const reorderPin = useFooterPinsStore((s) => s.reorderPin);
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
  );
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (over && active.id !== over.id)
      reorderPin(active.id as FooterActionId, over.id as FooterActionId);
  };

  return (
    // Footer labels are plain text, so they never need to stay open for the
    // pointer to travel into them. Radix's hoverable-content grace area would
    // otherwise keep the previous icon's label up — and ignore the next icon —
    // while the pointer slides sideways along the strip.
    <TooltipProvider disableHoverableContent>
      <div
        ref={container}
        data-testid="sidebar-footer"
        className={cn(
          "flex shrink-0 gap-1",
          collapsed
            ? "flex-col items-center px-1 py-1.5"
            : "h-11 items-center px-2 pb-1.5",
        )}
      >
        {pageOpen ? (
          <SidebarBackButton collapsed={collapsed} />
        ) : (
          <>
            {/* The app menu anchors the start of the row; destinations pack
                beside it so the strip reads as one left-aligned group. */}
            <AppMenu
              tooltipSide={tooltipSide}
              onCustomize={() => setCustomizing(true)}
            />
            {/* Destinations reorder by drag; the menu stays outside the sortable
                list so it always anchors the start. */}
            <DndContext
              sensors={sensors}
              collisionDetection={closestCenter}
              onDragEnd={handleDragEnd}
            >
              <SortableContext
                items={visible.map((pin) => pin.id)}
                strategy={
                  collapsed
                    ? verticalListSortingStrategy
                    : horizontalListSortingStrategy
                }
              >
                {visible.map((pin) => (
                  <SortableFooterDestination
                    key={pin.id}
                    pin={pin}
                    tooltipSide={tooltipSide}
                  />
                ))}
              </SortableContext>
            </DndContext>
            {overflow.length > 0 && (
              <Popover open={overflowOpen} onOpenChange={setOverflowOpen}>
                <Tooltip>
                  <TooltipTrigger asChild>
                    <PopoverTrigger asChild>
                      <Button
                        variant="ghost"
                        size="icon"
                        aria-label="More footer destinations"
                        className="text-muted-foreground"
                      >
                        <MoreHorizontal className="size-4" />
                      </Button>
                    </PopoverTrigger>
                  </TooltipTrigger>
                  <TooltipContent side={tooltipSide}>
                    More
                  </TooltipContent>
                </Tooltip>
                <PopoverContent
                  side={collapsed ? "right" : "top"}
                  align="start"
                  className="w-64 p-2"
                >
                  <Eyebrow className="px-2 py-1">Footer destinations</Eyebrow>
                  <div className="thin-scrollbar [scrollbar-gutter:stable] max-h-[50vh] overflow-y-auto p-1">
                    {overflow.map((pin) => (
                      <div key={pin.id} className="py-0.5">
                        <FooterDestination
                          pin={pin}
                          labeled
                          fullWidth
                          tooltipSide="right"
                        />
                      </div>
                    ))}
                  </div>
                </PopoverContent>
              </Popover>
            )}
          </>
        )}
      </div>
      {customizing && (
        <CustomizeFooterDialog
          open={customizing}
          onOpenChange={setCustomizing}
        />
      )}
    </TooltipProvider>
  );
}
