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
import { MobilePickerContent } from "@/components/mobile/mobile-sheet";
import { Sheet, SheetTrigger } from "@/components/ui/sheet";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { cn } from "@/lib/utils";

import { useDraftPickerFocus } from "./use-draft-picker-focus";
import { focusCmdkOnOpen } from "./focus-cmdk-root";

type CheckoutMode = "current" | "worktree";

const WORKTREE_VALUE = "checkout-worktree";

export const SCOPE_TRIGGER =
  "inline-flex h-7.5 min-w-0 max-w-full items-center gap-1.5 rounded-sm px-2 text-body-sm text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground focus-visible:bg-sel data-[state=open]:bg-sel data-[state=open]:text-foreground disabled:cursor-not-allowed disabled:text-subtle-foreground [&>svg]:shrink-0";

interface DeviceProps {
  hostId: number | null;
  onChangeHostId: (hostId: number | null) => void;
  disabled?: boolean;
}

export function DeviceControl({ hostId, onChangeHostId, disabled }: DeviceProps) {
  const mobile = useMobileLayout();
  const [open, setOpen] = useState(false);
  const device = useDeviceTarget(hostId);
  const DeviceIcon = device.selected || device.unavailable ? Server : Monitor;
  const { triggerRef, noteChoice, focusComposer } = useDraftPickerFocus();

  const trigger = (
    <button
      type="button"
      disabled={disabled}
      aria-label={`Run on: ${device.label}`}
      title={device.label}
      className={SCOPE_TRIGGER}
    >
      <DeviceIcon
        aria-hidden
        className={cn("size-3.5", device.selected && "text-status-remote")}
      />
      <span className="max-w-35 truncate">{device.label}</span>
      <ChevronDown aria-hidden className="size-3 text-subtle-foreground" />
    </button>
  );
  const menu = (
    <>
      <Command
        loop
        data-run-location
        label="Choose device"
        defaultValue={device.selected ? `device-${device.selected.id}` : "this-device"}
        className="min-h-0 bg-transparent"
      >
        <CommandList
          className="max-h-80 overflow-y-auto thin-scrollbar"
          onWheel={(e) => e.stopPropagation()}
        >
          <DeviceOptions
            hostId={hostId}
            onSelectHostId={(next) => {
              noteChoice();
              setOpen(false);
              onChangeHostId(next);
            }}
          />
        </CommandList>
      </Command>
      <DeviceMenuFooter onDone={() => setOpen(false)} />
    </>
  );

  if (mobile) {
    return (
      <Sheet open={open} onOpenChange={setOpen}>
        <SheetTrigger asChild>{trigger}</SheetTrigger>
        <MobilePickerContent title="Run on" onDismiss={() => setOpen(false)}>
          {menu}
        </MobilePickerContent>
      </Sheet>
    );
  }
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger ref={triggerRef} asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        aria-label="Run on"
        className="flex max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[calc(100vw-1.25rem)] flex-col p-1.5"
        align="end"
        side="bottom"
        collisionPadding={10}
        onOpenAutoFocus={focusCmdkOnOpen}
        onCloseAutoFocus={focusComposer}
      >
        <Eyebrow className="block px-2 pb-1 pt-1">Run on</Eyebrow>
        {menu}
      </PopoverContent>
    </Popover>
  );
}

interface WorkspaceProps {
  checkoutMode: CheckoutMode;
  worktreeName: string;
  disabled?: boolean;
  onChangeCheckoutMode: (mode: CheckoutMode) => void;
  onChangeWorktreeName: (name: string) => void;
}

export function WorkspaceControl({
  checkoutMode,
  worktreeName,
  disabled,
  onChangeCheckoutMode,
  onChangeWorktreeName,
}: WorkspaceProps) {
  const mobile = useMobileLayout();
  const [open, setOpen] = useState(false);
  const [editing, setEditing] = useState(false);
  const [draftName, setDraftName] = useState("");
  // Mirrors `editing` synchronously: Enter, Esc, blur, and closing the menu
  // can all end one edit, and only the first of them may commit.
  const editingRef = useRef(false);
  const renameButtonRef = useRef<HTMLButtonElement>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const { triggerRef, noteChoice, focusComposer } = useDraftPickerFocus();

  const isWorktree = checkoutMode === "worktree";
  const typedName = worktreeName.trim();
  const workspaceLabel = isWorktree
    ? typedName || "New worktree"
    : "Current checkout";
  const focusMenu = () => {
    if (mobile) {
      renameButtonRef.current?.focus({ preventScroll: true });
      return;
    }
    contentRef.current?.querySelector<HTMLElement>("[cmdk-root]")?.focus();
  };

  const startEditing = () => {
    if (!mobile && !isWorktree) onChangeCheckoutMode("worktree");
    setDraftName(worktreeName);
    editingRef.current = true;
    setEditing(true);
  };

  const commitName = () => {
    if (!editingRef.current) return;
    editingRef.current = false;
    setEditing(false);
    if (mobile && !isWorktree) onChangeCheckoutMode("worktree");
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
    if (!next && editing) {
      if (mobile) cancelEditing();
      else commitName();
    }
    setOpen(next);
  };

  const pickCheckout = (mode: CheckoutMode) => {
    noteChoice();
    setOpen(false);
    onChangeCheckoutMode(mode);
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

  const WorkspaceIcon = isWorktree ? FolderGit2 : Folder;

  const trigger = (
    <button
      type="button"
      disabled={disabled}
      aria-label={`Workspace: ${workspaceLabel}`}
      title={workspaceLabel}
      className={SCOPE_TRIGGER}
    >
      <WorkspaceIcon aria-hidden className="size-3.5" />
      <span className={cn("max-w-45 truncate", isWorktree && typedName && "font-mono")}>
        {workspaceLabel}
      </span>
      <ChevronDown aria-hidden className="size-3 text-subtle-foreground" />
    </button>
  );
  const menu = (
    <Command
      loop
      data-run-location
      label="Choose workspace"
      defaultValue={isWorktree ? WORKTREE_VALUE : "checkout-current"}
      className="bg-transparent"
      onKeyDown={handleMenuKeyDown}
    >
      <CommandList
        className="max-h-80 min-h-0 flex-1 overflow-y-auto thin-scrollbar"
        onWheel={(e) => e.stopPropagation()}
      >
        {!mobile && <Eyebrow className="block px-2 pb-1 pt-1">Workspace</Eyebrow>}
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
                ref={renameButtonRef}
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
      </CommandList>
    </Command>
  );

  if (mobile) {
    return (
      <Sheet open={open} onOpenChange={handleOpenChange}>
        <SheetTrigger asChild>{trigger}</SheetTrigger>
        <MobilePickerContent
          title={editing ? "Worktree name" : "Workspace"}
          onDismiss={() => handleOpenChange(false)}
          onBack={editing ? cancelEditing : undefined}
        >
          {editing ? (
            <div className="mobile-worktree-name">
              <input
                autoFocus
                aria-label="Worktree name"
                autoCapitalize="none"
                autoComplete="off"
                autoCorrect="off"
                spellCheck={false}
                enterKeyHint="done"
                placeholder="Automatic name"
                value={draftName}
                onChange={(e) => setDraftName(e.target.value)}
                onKeyDown={handleNameKeyDown}
              />
              <button
                type="button"
                className="mobile-primary"
                onClick={() => {
                  commitName();
                  requestAnimationFrame(focusMenu);
                }}
              >
                Done
              </button>
            </div>
          ) : menu}
        </MobilePickerContent>
      </Sheet>
    );
  }
  return (
    <Popover open={open} onOpenChange={handleOpenChange}>
      <PopoverTrigger ref={triggerRef} asChild>{trigger}</PopoverTrigger>
      <PopoverContent
        ref={contentRef}
        aria-label="Workspace"
        onCloseAutoFocus={focusComposer}
        className="flex max-h-[var(--radix-popover-content-available-height)] w-72 max-w-[calc(100vw-1.25rem)] flex-col p-1.5"
        align="start"
        side="bottom"
        collisionPadding={10}
        onOpenAutoFocus={focusCmdkOnOpen}
        onEscapeKeyDown={(event) => {
          // Esc while renaming reverts the name, leaving the menu open.
          if (!editing) return;
          event.preventDefault();
          cancelEditing();
        }}
      >
        {menu}
      </PopoverContent>
    </Popover>
  );
}
