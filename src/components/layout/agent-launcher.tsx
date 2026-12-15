import { useCallback, useEffect, useRef, useState } from "react";
import {
  Pin,
  PinOff,
  Plus,
  Terminal,
  Globe,
  Settings,
  ExternalLink,
} from "lucide-react";

import {
  Command,
  CommandEmpty,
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
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { ScrollEdgeFade, useScrollEdges } from "@/components/ui/scroll-edge-fade";
import { PresetIcon } from "@/components/icons/preset-icon";
import {
  BAND_ACTIVE_FILL,
  BAND_CONTROL_HOVER,
  BAND_CONTROL_RADIUS,
} from "@/components/layout/titlebar-control-style";
import {
  isPresetInstalled,
  usePresetAvailability,
} from "@/hooks/use-preset-availability";
import { usePresetStore } from "@/hooks/use-preset-store";
import { launchDraftWithPreset } from "@/lib/agent-chat/draft-preset-launch";
import { draftHostId } from "@/lib/agent-chat/materialize";
import { cn } from "@/lib/utils";
import { toast, reportFailure } from "@/lib/toast";
import type { ChatDraft } from "@/stores/chat-draft-store";
import { useTitlebarPinsStore } from "@/stores/titlebar-pins-store";
import { partialPresetStatusMessage } from "@/lib/confirmed-preset-tabs";
import { useUIStore } from "@/stores/ui-store";
import {
  applyPreset,
  activateTab,
  activateWorkspace,
  createBrowserPane,
  createTab,
} from "@/tauri/commands";
import { launchAgentChatPane } from "@/lib/agent-chat/launch-pane";
import type { TerminalPreset, WorkspaceSnapshot } from "@/tauri/types";
import { describeError } from "@/lib/describe-error";

function TitlebarPinToggle({
  presetId,
  destination,
}: {
  presetId: string;
  destination: string;
}) {
  const pinned = useTitlebarPinsStore((s) => s.pinnedIds.includes(presetId));

  const stop = (e: React.SyntheticEvent) => {
    e.stopPropagation();
  };

  return (
    <div className="relative ml-auto flex shrink-0 items-center">
      {!pinned && (
        <span
          data-testid={`launcher-destination-${presetId}`}
          className="font-mono text-caption text-subtle-foreground transition-opacity duration-150 group-hover/command-item:opacity-0 group-data-selected/command-item:opacity-0"
        >
          {destination}
        </span>
      )}
      <button
        type="button"
        aria-label={pinned ? "Unpin from title bar" : "Pin to title bar"}
        title={pinned ? "Unpin from title bar" : "Pin to title bar"}
        data-testid={`launcher-pin-toggle-${presetId}`}
        onPointerDown={stop}
        onMouseDown={stop}
        onClick={(e) => {
          e.stopPropagation();
          e.preventDefault();
          useTitlebarPinsStore.getState().toggleTitlebarPin(presetId);
        }}
        className={cn(
          "flex size-5 shrink-0 items-center justify-center rounded-sm transition-[color,opacity] duration-150 focus-visible:opacity-100 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
          pinned
            ? "text-foreground hover:text-muted-foreground"
            : "absolute right-0 top-1/2 -translate-y-1/2 text-muted-foreground opacity-0 group-hover/command-item:opacity-100 group-data-selected/command-item:opacity-100 hover:text-foreground",
        )}
      >
        {pinned ? (
          <>
            <Pin
              data-testid={`launcher-pin-icon-${presetId}`}
              className="size-3 group-hover/command-item:hidden group-data-selected/command-item:hidden"
            />
            <PinOff
              data-testid={`launcher-unpin-icon-${presetId}`}
              className="hidden size-3 group-hover/command-item:block group-data-selected/command-item:block"
            />
          </>
        ) : (
          <Pin
            data-testid={`launcher-pin-icon-${presetId}`}
            className="size-3"
          />
        )}
      </button>
    </div>
  );
}

function PresetPinnedBadge({ presetId }: { presetId: string }) {
  return (
    <span
      data-testid={`launcher-preset-pinned-${presetId}`}
      className="shrink-0 font-mono text-caption text-subtle-foreground"
    >
      pinned
    </span>
  );
}

function CliPresetLabel({
  preset,
  installed,
}: {
  preset: TerminalPreset;
  installed: boolean;
}) {
  return (
    <>
      <PresetIcon
        icon={preset.icon}
        className={cn("size-4", !installed && "opacity-50")}
      />
      <span
        className={cn("flex-1 truncate", !installed && "text-muted-foreground")}
      >
        {preset.name}
      </span>
    </>
  );
}

const NOT_INSTALLED = "not installed";

const LAUNCHER_ITEM_CLASS =
  "h-7.5 rounded-sm px-2 py-0 text-body-sm";

function LauncherDestination({
  presetId,
  children,
}: {
  presetId: string;
  children: React.ReactNode;
}) {
  return (
    <span
      data-testid={`launcher-destination-${presetId}`}
      className="ml-auto shrink-0 font-mono text-caption text-subtle-foreground"
    >
      {children}
    </span>
  );
}

function LauncherCommandList({
  children,
  testId,
  onManagePresets,
}: {
  children: React.ReactNode;
  testId: string;
  onManagePresets?: () => void;
}) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const overflow = useScrollEdges(listRef);

  return (
    <div className="relative min-h-0">
      <CommandList
        ref={listRef}
        data-testid={`${testId}-list`}
        // Keep keyboard selection clear of the fades and sticky footer.
        // Tall enough for the usual presets without scrolling, capped by the
        // room Radix measures below the trigger less the search row, so a
        // short window still scrolls instead of running off-screen.
        className="thin-scrollbar max-h-[min(28rem,calc(var(--radix-popover-content-available-height,20rem)-3rem))] scroll-pt-5 scroll-pb-16"
      >
        {children}
        <div className="sticky bottom-0 z-20">
          <ScrollEdgeFade
            edge="bottom"
            visible={overflow.bottom}
            data-testid={`${testId}-bottom-fade`}
            className="bottom-full h-6.5"
          />
          {onManagePresets && <LauncherFooter onSelect={onManagePresets} />}
        </div>
      </CommandList>
      <ScrollEdgeFade
        edge="top"
        visible={overflow.top}
        data-testid={`${testId}-top-fade`}
        className="h-4.5"
      />
    </div>
  );
}

function LauncherFooter({ onSelect }: { onSelect: () => void }) {
  return (
    <CommandGroup className="bg-popover p-1">
      <CommandItem
        value="manage presets"
        onSelect={onSelect}
        showCheckmark={false}
        className="h-7.5 rounded-sm px-2 py-0 text-body-sm"
      >
        <Settings className="size-3.5 text-muted-foreground" />
        <span className="flex-1 text-muted-foreground">Manage presets…</span>
        <ExternalLink className="size-3 text-subtle-foreground" />
      </CommandItem>
    </CommandGroup>
  );
}

interface AgentLauncherProps {
  workspace: WorkspaceSnapshot;
  mobile?: boolean;
}

function useLauncherOpenRequest(open: () => void, enabled: boolean) {
  const request = useUIStore((s) => s.launcherOpenRequest);
  const handled = useRef(request);
  useEffect(() => {
    if (request === handled.current) return;
    handled.current = request;
    if (enabled) open();
  }, [request, enabled, open]);
}

export function AgentLauncher({ workspace, mobile = false }: AgentLauncherProps) {
  const [open, setOpen] = useState(false);
  const skipFocusReturn = useRef(false);
  const launcher = useRef<HTMLDivElement>(null);
  const presetStore = usePresetStore();
  const shiftHeld = useRef(false);
  const installed = usePresetAvailability(open && !mobile);

  const handleOpenChange = (next: boolean) => {
    shiftHeld.current = false;
    setOpen(next);
  };
  useLauncherOpenRequest(() => handleOpenChange(true), !mobile);

  const workspaceId = workspace.workspace_id;

  const presets = presetStore?.presets ?? [];
  const chatPresets = presets.filter((p) => p.kind === "chat_agent");
  const cliPresets = presets
    .filter((p) => p.kind === "cli")
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));

  const launchChat = () => {
    skipFocusReturn.current = true;
    const focused = document.activeElement;
    if (focused instanceof HTMLElement && launcher.current?.contains(focused)) focused.blur();
    setOpen(false);
    launchAgentChatPane(workspaceId, null, null, "new_tab").catch((err) => {
      toast.error(`Chat Agent: ${describeError(err)}`);
      console.error("[agent-launcher] chat launch failed:", err);
    });
  };

  const launchCli = (preset: TerminalPreset) => {
    const split = shiftHeld.current;
    shiftHeld.current = false;
    setOpen(false);
    const modelSelection = preset.launch_config?.model_selection ?? null;
    applyPreset(
      workspaceId,
      preset.id,
      split ? "split_pane" : "new_tab",
      null,
      modelSelection,
    ).catch((err) => {
      toast.error(`${preset.name}: ${describeError(err)}`);
      console.error("[agent-launcher] applyPreset failed:", err);
    });
  };

  const createTerminal = () => {
    setOpen(false);
    createTab(workspaceId, "terminal").catch(reportFailure("Couldn't open a terminal tab"));
  };

  const createBrowser = () => {
    setOpen(false);
    const surface = workspace.surfaces.find(
      (s) => s.surface_id === workspace.active_surface_id,
    );
    if (surface) createBrowserPane(surface.active_pane_id).catch(reportFailure("Couldn't open a browser pane"));
  };

  const managePresets = () => {
    setOpen(false);
    useUIStore.getState().setShowSettings(true, "presets");
  };

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <Tooltip>
        <PopoverTrigger asChild>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="Launch an agent"
              data-testid="agent-launcher-trigger"
              className={cn(
                "flex size-7 shrink-0 items-center justify-center",
                BAND_CONTROL_RADIUS,
                BAND_CONTROL_HOVER,
                "active:bg-sel",
                open ? cn(BAND_ACTIVE_FILL, "text-foreground") : "text-muted-foreground",
              )}
            >
              <Plus className="size-4" />
            </button>
          </TooltipTrigger>
        </PopoverTrigger>
        <TooltipContent side="bottom" shortcut="openLauncher">
          Launch an agent
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        ref={launcher}
        align="start"
        sideOffset={6}
        className="w-80 overflow-hidden p-0"
        data-testid="agent-launcher-popover"
        onPointerDownCapture={() => {
          skipFocusReturn.current = true;
        }}
        onKeyDownCapture={() => {
          if (open) skipFocusReturn.current = false;
        }}
        onCloseAutoFocus={(event) => {
          if (skipFocusReturn.current) event.preventDefault();
          skipFocusReturn.current = false;
        }}
      >
        <Command label="Search agents and tools">
          <CommandInput
            placeholder="Launch an agent…"
            onKeyDown={(e) => {
              shiftHeld.current = e.shiftKey;
            }}
          />
          <LauncherCommandList
            testId="agent-launcher"
            onManagePresets={mobile ? undefined : managePresets}
          >
            <CommandEmpty>No matches.</CommandEmpty>
            {mobile && (
              <CommandGroup heading="Agent">
                <CommandItem value="new chat" onSelect={launchChat} showCheckmark={false} className={LAUNCHER_ITEM_CLASS}>
                  <Plus className="size-4" />
                  <span className="flex-1">New chat</span>
                </CommandItem>
              </CommandGroup>
            )}
            {!mobile && chatPresets.length > 0 && (
              <CommandGroup heading="GUI">
                {chatPresets.map((preset) => (
                  <CommandItem
                    key={preset.id}
                    value={`gui ${preset.name}`}
                    onSelect={launchChat}
                    data-testid={`launcher-gui-${preset.id}`}
                    showCheckmark={false}
                    className={LAUNCHER_ITEM_CLASS}
                  >
                    <PresetIcon icon={preset.icon} className="size-4" />
                    <span className="flex-1 truncate">{preset.name}</span>
                    {preset.pinned && <PresetPinnedBadge presetId={preset.id} />}
                    <TitlebarPinToggle
                      presetId={preset.id}
                      destination="in app"
                    />
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {!mobile && cliPresets.length > 0 && (
              <CommandGroup
                heading="CLI agents"
              >
                {cliPresets.map((preset) => {
                  const ready = isPresetInstalled(installed, preset.id);
                  return (
                    <CommandItem
                      key={preset.id}
                      value={`cli ${preset.name}`}
                      onMouseDown={(e) => {
                        shiftHeld.current = e.shiftKey;
                      }}
                      onSelect={() => launchCli(preset)}
                      data-testid={`launcher-cli-${preset.id}`}
                      data-installed={ready}
                      showCheckmark={false}
                      className={LAUNCHER_ITEM_CLASS}
                    >
                      <CliPresetLabel preset={preset} installed={ready} />
                      <TitlebarPinToggle
                        presetId={preset.id}
                        destination={ready ? "terminal" : NOT_INSTALLED}
                      />
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )}
            <CommandGroup heading="Panes">
              <CommandItem
                value="pane terminal"
                onSelect={createTerminal}
                showCheckmark={false}
                className={LAUNCHER_ITEM_CLASS}
              >
                <Terminal className="size-4" />
                <span className="flex-1">Terminal</span>
              </CommandItem>
              <CommandItem
                value="pane browser"
                onSelect={createBrowser}
                showCheckmark={false}
                className={LAUNCHER_ITEM_CLASS}
              >
                <Globe className="size-4" />
                <span className="flex-1">Browser</span>
              </CommandItem>
            </CommandGroup>
          </LauncherCommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

interface DraftAgentLauncherProps {
  draft: ChatDraft;
}

/**
 * The `+` launcher for the GUI-chrome DRAFT titlebar variant (see
 * `useDraftGuiChrome` in src/hooks/use-gui-chrome.ts). Replaces the
 * legacy draft `PresetBar` row: picking a preset here materialises the
 * draft via `launchDraftWithPreset` — committing the composed prompt
 * (possibly empty) into a fresh workspace spawning only that preset's
 * pane — instead of launching onto an existing workspace.
 *
 * Mirrors the legacy draft PresetBar's rules: hidden on a Home-target
 * draft (CLI presets need project context, and a Chat Agent click
 * would duplicate the chat being composed — picking a project via
 * Thread Scope makes it appear), and disabled while a materialise is
 * in flight so presets can't be swapped mid-flight. No Panes section
 * — there is no live surface to split or add tabs to yet. With a device
 * picked, chat presets start on that device; CLI presets run in a local
 * terminal, so they're disabled there.
 */
export function DraftAgentLauncher({ draft }: DraftAgentLauncherProps) {
  const [open, setOpen] = useState(false);
  const pointerClose = useRef(false);
  const presetStore = usePresetStore();
  const installed = usePresetAvailability(open);

  const presets = presetStore?.presets ?? [];
  const chatPresets = presets.filter((p) => p.kind === "chat_agent");
  const cliPresets = presets
    .filter((p) => p.kind === "cli")
    .sort((a, b) => Number(b.pinned) - Number(a.pinned));
  const openForShortcut = useCallback(() => setOpen(true), []);
  useLauncherOpenRequest(
    openForShortcut,
    draft.target.kind !== "home" && !draft.promoting,
  );

  if (draft.target.kind === "home") return null;
  const onDevice = draftHostId(draft) !== null;

  const launch = (preset: TerminalPreset) => {
    setOpen(false);
    void launchDraftWithPreset(draft.draftId, preset).then((result) => {
      if (!result.success) {
        toast.error(`${preset.name}: ${result.error ?? "Send failed"}`);
      } else if (result.partialPreset) {
        const partial = result.partialPreset;
        const confirmedTabId = partial.confirmedTabId;
        toast.warning(
          `${partialPresetStatusMessage(preset.name, partial, { tabId: confirmedTabId, openTabCount: partial.openTabCount })}${result.manualPromptRequired || result.retainedDraft ? " The prompt remains in Drafts." : ""}`,
          confirmedTabId ? {
            action: {
              label: "Open terminal",
              onClick: () => {
                void activateWorkspace(result.workspaceId)
                  .then(() => activateTab(result.workspaceId, confirmedTabId))
                  .catch((error) => toast.failure("Couldn't open terminal tab", error));
              },
            },
          } : undefined,
        );
      } else if (result.manualPromptRequired) {
        toast.info(`${preset.name} launch command reached a terminal. Your prompt is saved in Drafts; paste it only when the agent's input is visible.`);
      }
    });
  };

  const managePresets = () => {
    setOpen(false);
    useUIStore.getState().setShowSettings(true, "presets");
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <Tooltip>
        <PopoverTrigger asChild>
          <TooltipTrigger asChild>
            <button
              type="button"
              aria-label="Launch an agent"
              data-testid="draft-agent-launcher-trigger"
              disabled={draft.promoting}
              className={cn(
                "flex size-7 shrink-0 items-center justify-center",
                BAND_CONTROL_RADIUS,
                BAND_CONTROL_HOVER,
                "active:bg-sel",
                open ? cn(BAND_ACTIVE_FILL, "text-foreground") : "text-muted-foreground",
                draft.promoting && "pointer-events-none text-subtle-foreground",
              )}
            >
              <Plus className="size-4" />
            </button>
          </TooltipTrigger>
        </PopoverTrigger>
        <TooltipContent side="bottom" shortcut="openLauncher">
          Launch an agent
        </TooltipContent>
      </Tooltip>
      <PopoverContent
        align="start"
        sideOffset={6}
        className="w-80 overflow-hidden p-0"
        data-testid="draft-agent-launcher-popover"
        onPointerDownCapture={() => {
          pointerClose.current = true;
        }}
        onKeyDownCapture={() => {
          pointerClose.current = false;
        }}
        onCloseAutoFocus={(event) => {
          if (pointerClose.current) event.preventDefault();
          pointerClose.current = false;
        }}
      >
        <Command label="Search agents and tools">
          <CommandInput placeholder="Start with an agent…" />
          <LauncherCommandList
            testId="draft-agent-launcher"
            onManagePresets={managePresets}
          >
            <CommandEmpty>No matches.</CommandEmpty>
            {chatPresets.length > 0 && (
              <CommandGroup heading="GUI">
                {chatPresets.map((preset) => (
                  <CommandItem
                    key={preset.id}
                    value={`gui ${preset.name}`}
                    onSelect={() => launch(preset)}
                    data-testid={`draft-launcher-gui-${preset.id}`}
                    showCheckmark={false}
                    className={LAUNCHER_ITEM_CLASS}
                  >
                    <PresetIcon icon={preset.icon} className="size-4" />
                    <span className="flex-1 truncate">{preset.name}</span>
                    <LauncherDestination presetId={`draft-${preset.id}`}>
                      in app
                    </LauncherDestination>
                  </CommandItem>
                ))}
              </CommandGroup>
            )}
            {cliPresets.length > 0 && (
              <CommandGroup
                heading="CLI agents"
              >
                {cliPresets.map((preset) => {
                  const ready = isPresetInstalled(installed, preset.id);
                  return (
                    <CommandItem
                      key={preset.id}
                      value={`cli ${preset.name}`}
                      onSelect={() => launch(preset)}
                      disabled={onDevice}
                      data-testid={`draft-launcher-cli-${preset.id}`}
                      data-installed={ready}
                      showCheckmark={false}
                      className={LAUNCHER_ITEM_CLASS}
                    >
                      <CliPresetLabel preset={preset} installed={ready} />
                      <LauncherDestination presetId={`draft-${preset.id}`}>
                        {onDevice ? "local only" : ready ? "terminal" : NOT_INSTALLED}
                      </LauncherDestination>
                    </CommandItem>
                  );
                })}
              </CommandGroup>
            )}
          </LauncherCommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
