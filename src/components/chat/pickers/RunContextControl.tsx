import { useRef, useState, type KeyboardEvent } from "react";
import {
  ChevronDown,
  Folder,
  FolderGit2,
  Monitor,
  Pencil,
  Server,
} from "lucide-react";

import {
  DEVICE_ROW,
  DeviceMenuFooter,
  DeviceOptions,
  SelectedMark,
  useDeviceTarget,
} from "@/components/hosts/device-picker";
import { Command, CommandItem, CommandList } from "@/components/ui/command";
import { Eyebrow } from "@/components/ui/eyebrow";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { useHosts } from "@/stores/hosts-store";

import { COMPOSER_STRIP_SURFACE } from "../composer-surface";
import { focusCmdkOnOpen } from "./focus-cmdk-root";

type CheckoutMode = "current" | "worktree";

const WORKTREE_VALUE = "checkout-worktree";

/** A quiet "label value ⌄" text button, as the scope row draws them. It
 *  carries its own opaque fill (the row has none), so the translucent
 *  selection tint is layered on as an image over that fill instead of
 *  replacing it, which would let the landing art show through. */
export const SCOPE_TRIGGER =
  `${COMPOSER_STRIP_SURFACE} ` +
  "group/run inline-flex h-6.5 min-w-0 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-label text-subtle-foreground transition-[color] duration-100 hover:bg-[image:linear-gradient(var(--color-sel),var(--color-sel))] focus-visible:bg-[image:linear-gradient(var(--color-sel),var(--color-sel))] data-[state=open]:bg-[image:linear-gradient(var(--color-sel),var(--color-sel))] disabled:cursor-not-allowed disabled:text-subtle-foreground";

export interface RunContextControlProps {
  /** Device the thread runs on (`HostView.id`); `null` = this device. */
  hostId: number | null;
  onChangeHostId: (hostId: number | null) => void;
  /** Whether the project offers checkout choices (a git project). Without
   *  them the control is a plain device picker. */
  showWorkspace: boolean;
  checkoutMode: CheckoutMode;
  worktreeName: string;
  disabled?: boolean;
  onChangeCheckoutMode: (mode: CheckoutMode) => void;
  onChangeWorktreeName: (name: string) => void;
}

/**
 * "Where does this thread run?" — device and workspace in one control, the
 * first item in the new-thread scope row. It reads "Run on This device ·
 * New worktree" (the worktree's name once typed, or "Current checkout").
 * The menu lists the devices (once any are configured) above the workspace
 * choices, and the "New worktree" row renames in place behind a pencil
 * that only appears on the hovered or highlighted row.
 */
export function RunContextControl({
  hostId,
  onChangeHostId,
  showWorkspace,
  checkoutMode,
  worktreeName,
  disabled,
  onChangeCheckoutMode,
  onChangeWorktreeName,
}: RunContextControlProps) {
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState("");
  // Mirrors `editing` synchronously: Enter, Esc, blur, and closing the menu
  // can all end one edit, and only the first of them may commit.
  const editingRef = useRef(false);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const hosts = useHosts();
  const device = useDeviceTarget(hostId);

  const isWorktree = checkoutMode === "worktree";
  const typedName = worktreeName.trim();
  const workspaceLabel = isWorktree
    ? typedName || "New worktree"
    : "Current checkout";
  // A selected device keeps the list too: if the host list failed to load,
  // "this device" is the only way back from a target that reads unavailable.
  const showDevices = hosts.length > 0 || !showWorkspace || hostId !== null;

  const focusMenu = () => {
    contentRef.current?.querySelector<HTMLElement>("[cmdk-root]")?.focus();
  };

  const startEditing = () => {
    if (!isWorktree) onChangeCheckoutMode("worktree");
    setDraftName(worktreeName);
    editingRef.current = true;
    setEditing(true);
  };

  const commitName = () => {
    if (!editingRef.current) return;
    editingRef.current = false;
    setEditing(false);
    onChangeWorktreeName(draftName.trim());
  };

  const cancelEditing = () => {
    editingRef.current = false;
    setEditing(false);
    // The input unmounts with focus inside it; hand focus back to cmdk so
    // the arrow keys keep working.
    requestAnimationFrame(focusMenu);
  };

  const handleOpenChange = (next: boolean) => {
    if (!next && editing) commitName();
    setOpen(next);
  };

  const pickCheckout = (mode: CheckoutMode) => {
    setOpen(false);
    onChangeCheckoutMode(mode);
  };

  const pickDevice = (next: number | null) => {
    setOpen(false);
    onChangeHostId(next);
  };

  // F2 renames the highlighted "New worktree" row, as in a file list.
  const handleMenuKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key !== "F2" || editing) return;
    const highlighted = event.currentTarget.querySelector(
      '[cmdk-item][data-selected="true"]',
    );
    if (highlighted?.getAttribute("data-value") !== WORKTREE_VALUE) return;
    event.preventDefault();
    startEditing();
  };

  const handleNameKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // Keep cmdk's arrow/Enter handling on the root out of the text field.
    event.stopPropagation();
    // Enter that confirms an IME candidate belongs to the composition.
    if (event.nativeEvent.isComposing || event.keyCode === 229) return;
    if (event.key === "Enter") {
      event.preventDefault();
      commitName();
      requestAnimationFrame(focusMenu);
    }
  };

  const DeviceIcon = device.selected || device.unavailable ? Server : Monitor;
  const WorkspaceIcon = isWorktree ? FolderGit2 : Folder;
  const accessibleName = showWorkspace
    ? `Run on: ${device.label} · ${workspaceLabel}`
    : `Run on: ${device.label}`;

  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={accessibleName}
          className={SCOPE_TRIGGER}
        >
          <DeviceIcon
            aria-hidden
            className={cn(
              "size-3.5",
              device.selected ? "text-status-remote" : "text-muted-foreground",
            )}
          />
          <span aria-hidden>Run on</span>
          <span aria-hidden className="max-w-35 truncate text-foreground">
            {device.label}
          </span>
          {showWorkspace && (
            <>
              <span aria-hidden>·</span>
              <WorkspaceIcon aria-hidden className="size-3.5 text-muted-foreground" />
              <span
                aria-hidden
                className={cn(
                  "max-w-45 truncate text-foreground",
                  isWorktree && typedName && "font-mono",
                )}
              >
                {workspaceLabel}
              </span>
            </>
          )}
          <ChevronDown aria-hidden className="size-3 shrink-0" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        className="flex max-h-[var(--radix-popover-content-available-height)] w-65 flex-col p-1.5"
        align="start"
        side="top"
        collisionPadding={10}
        onOpenAutoFocus={focusCmdkOnOpen}
        onEscapeKeyDown={(event) => {
          // Esc while renaming reverts the name, leaving the menu open.
          if (!editing) return;
          event.preventDefault();
          cancelEditing();
        }}
      >
        <Command loop className="bg-transparent" onKeyDown={handleMenuKeyDown}>
          <CommandList
            className="max-h-80 min-h-0 flex-1 overflow-y-auto thin-scrollbar"
            onWheel={(e) => e.stopPropagation()}
          >
            {showDevices && (
              <>
                <Eyebrow className="block px-2 pb-1 pt-1">Run on</Eyebrow>
                <DeviceOptions hostId={hostId} onSelectHostId={pickDevice} />
              </>
            )}
            {showWorkspace && (
              <>
                <Eyebrow className={cn("block px-2 pb-1", showDevices ? "pt-3" : "pt-1")}>Workspace</Eyebrow>
                <CommandItem
                  value="checkout-current"
                  onSelect={() => pickCheckout("current")}
                  showCheckmark={false}
                  className={DEVICE_ROW}
                >
                  <Folder className="size-3.5 text-muted-foreground" />
                  <span className="min-w-0 truncate">Current checkout</span>
                  {!isWorktree && (
                    <span className="ml-auto flex">
                      <SelectedMark />
                    </span>
                  )}
                </CommandItem>
                <CommandItem
                  value={WORKTREE_VALUE}
                  onSelect={() => {
                    if (!editing) pickCheckout("worktree");
                  }}
                  showCheckmark={false}
                  className={DEVICE_ROW}
                >
                  <FolderGit2 className="size-3.5 text-muted-foreground" />
                  <span className="shrink-0">New worktree</span>
                  {editing ? (
                    <input
                      autoFocus
                      value={draftName}
                      onChange={(e) => setDraftName(e.target.value)}
                      onKeyDown={handleNameKeyDown}
                      onBlur={commitName}
                      onClick={(e) => e.stopPropagation()}
                      onPointerDown={(e) => e.stopPropagation()}
                      placeholder="auto-name if empty"
                      aria-label="Worktree name"
                      spellCheck={false}
                      className="ml-auto h-6 min-w-0 flex-1 rounded-sm border border-line-strong bg-popover px-1.5 font-mono text-caption text-foreground outline-none placeholder:text-subtle-foreground focus:border-subtle-foreground"
                    />
                  ) : (
                    <span className="ml-auto flex min-w-0 items-center gap-1">
                      {typedName && (
                        <span className="min-w-0 truncate font-mono text-caption text-subtle-foreground">
                          {typedName}
                        </span>
                      )}
                      <button
                        type="button"
                        aria-label="Rename worktree"
                        title="Rename (F2)"
                        onClick={(e) => {
                          e.stopPropagation();
                          startEditing();
                        }}
                        onPointerDown={(e) => e.stopPropagation()}
                        // cmdk's root turns Enter into a select of the
                        // highlighted row; keep the button's own activation.
                        onKeyDown={(e) => e.stopPropagation()}
                        className="grid size-5 shrink-0 place-items-center rounded-sm text-muted-foreground opacity-0 transition-[opacity,color,background-color] duration-100 group-hover/command-item:opacity-100 group-data-[selected=true]/command-item:opacity-100 hover:bg-sel hover:text-foreground focus-visible:opacity-100 in-[[data-mobile]]:opacity-100"
                      >
                        <Pencil className="size-3" />
                      </button>
                      {isWorktree && <SelectedMark />}
                    </span>
                  )}
                </CommandItem>
              </>
            )}
          </CommandList>
        </Command>
        <DeviceMenuFooter onDone={() => setOpen(false)} />
      </PopoverContent>
    </Popover>
  );
}
