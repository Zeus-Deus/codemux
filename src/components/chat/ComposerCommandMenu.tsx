import { Command as CommandPrimitive } from "cmdk";
import { Search } from "lucide-react";
import { useEffect, useRef, type SyntheticEvent } from "react";

import { KbdKeys } from "@/components/ui/kbd";
import { KeyHint } from "@/components/ui/key-hint";
import { formatKeyCombo } from "@/components/ui/menu-chrome";
import { ScrollEdgeFade, useScrollEdges } from "@/components/ui/scroll-edge-fade";
import { cn } from "@/lib/utils";
import {
  groupSlashItems,
  type SlashCommandItem,
} from "@/lib/agent-chat/slash-commands";

import {
  COMMAND_MENU_GROUP_HEADING,
  COMMAND_MENU_ICON,
  COMMAND_MENU_ROW,
  COMMAND_MENU_SURFACE,
  commandGroupLabel,
} from "./command-menu-styles";
import { useRoomAbove } from "./command-menu-room";
import type { SlashCommandFooterNote } from "./SlashCommandPopup";

const stopRowSelection = (event: SyntheticEvent) => event.stopPropagation();

interface Props {
  inSheet?: boolean;
  open: boolean;
  items: SlashCommandItem[];
  query: string;
  onQueryChange: (next: string) => void;
  onSelect: (item: SlashCommandItem) => void;
  onEscape: () => void;
  placeholder?: string;
  footerNote?: SlashCommandFooterNote | null;
  submode: string;
  headerSlot?: React.ReactNode;
  groupShortcuts?: Readonly<Record<string, string>>;
}

export function ComposerCommandMenu({
  inSheet = false,
  open,
  items,
  query,
  onQueryChange,
  onSelect,
  onEscape,
  placeholder = "Search or type /",
  footerNote = null,
  submode,
  headerSlot = null,
  groupShortcuts,
}: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const edges = useScrollEdges(listRef, open);
  const rootRef = useRef<HTMLDivElement>(null);
  const room = useRoomAbove(rootRef, open && !inSheet);

  useEffect(() => {
    if (!open || inSheet || window.matchMedia?.("(pointer: coarse)").matches) return;
    const raf = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [open, submode, inSheet]);

  if (!open) return null;

  const groups = groupSlashItems(items);
  const twoColumn = !inSheet && submode === "main" && query.trim() === "" && groups.length > 1;

  return (
    <div
      ref={rootRef}
      data-testid="composer-command-menu"
      style={room === undefined ? undefined : { maxHeight: room }}
      className={inSheet ? "flex min-h-0 flex-1 flex-col" : cn(
        "absolute bottom-full left-0 z-[60] mb-2 flex max-w-full flex-col overflow-hidden",
        twoColumn ? "w-115" : "w-95",
        COMMAND_MENU_SURFACE,
        "rise-in",
      )}
      onKeyDown={(e) => {
        if (!inSheet && e.key === "Escape") {
          e.preventDefault();
          onEscape();
        }
      }}
    >
      <CommandPrimitive
        shouldFilter={false}
        loop
        label="Search commands"
        className="flex min-h-0 flex-col"
      >
        <div className="flex h-10 shrink-0 items-center gap-2.5 px-3.5">
          <Search
            className="size-3.5 shrink-0 text-subtle-foreground"
            aria-hidden
          />
          <CommandPrimitive.Input
            ref={inputRef}
            value={query}
            onValueChange={onQueryChange}
            placeholder={placeholder}
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            data-testid="composer-command-search"
            className={cn(
              "flex-1 bg-transparent text-body-sm text-foreground",
              "outline-none placeholder:text-subtle-foreground",
            )}
          />
        </div>
        {headerSlot && (
          <div
            data-testid="composer-command-menu-config"
            onKeyDown={(e) => {
              if (e.key !== "Escape" || e.defaultPrevented) e.stopPropagation();
            }}
            className="flex shrink-0 items-center gap-0.5 px-1.5 pb-1"
          >
            {headerSlot}
          </div>
        )}
        <div className="relative flex min-h-0 flex-col">
          <CommandPrimitive.List
            ref={listRef}
            className={cn(
              "thin-scrollbar max-h-85 min-h-0 scroll-py-5 overflow-x-hidden overflow-y-auto px-1.5 pb-1.5 outline-none",
              twoColumn &&
                "**:[[cmdk-list-sizer]]:columns-2 **:[[cmdk-list-sizer]]:gap-x-1.5 **:[[cmdk-group]]:break-inside-avoid",
            )}
          >
            {items.length === 0 ? (
              <div className="px-3 py-6 text-center text-label text-muted-foreground">
                No matches
              </div>
            ) : (
              groups.map(({ group, items: groupItems }) => (
                <CommandPrimitive.Group
                  key={group}
                  heading={
                    !inSheet && groupShortcuts?.[group] ? (
                      <span className="flex items-center justify-between gap-2">
                        {commandGroupLabel(group)}
                        <span className="pointer-coarse:hidden">
                          <KbdKeys keys={formatKeyCombo(groupShortcuts[group])} />
                        </span>
                      </span>
                    ) : (
                      commandGroupLabel(group)
                    )
                  }
                  className={COMMAND_MENU_GROUP_HEADING}
                >
                  {groupItems.map((item) => {
                    const Icon = item.icon;
                    const disabled = item.disabled === true;
                    return (
                      <CommandPrimitive.Item
                        key={item.id}
                        value={item.id}
                        disabled={disabled}
                        onSelect={() => {
                          if (disabled) return;
                          onSelect(item);
                        }}
                        data-testid={`slash-item-${item.id}`}
                        data-disabled={disabled || undefined}
                        title={item.description}
                        className={cn(
                          COMMAND_MENU_ROW,
                          item.stacked ? "min-h-8 py-1.5" : "h-7.5",
                          disabled && "cursor-not-allowed text-subtle-foreground",
                        )}
                      >
                        {Icon && (
                          <Icon
                            className={cn(
                              "size-3.5 shrink-0",
                              item.iconClassName ?? COMMAND_MENU_ICON,
                            )}
                            aria-hidden
                          />
                        )}
                        {item.stacked ? (
                          <span className="flex min-w-0 flex-1 flex-col gap-px">
                            <span className={cn("truncate leading-tight", disabled ? "text-subtle-foreground" : "text-foreground")}>
                              {item.label}
                            </span>
                            {item.description && (
                              <span className="truncate text-label leading-tight text-muted-foreground">
                                {item.description}
                              </span>
                            )}
                          </span>
                        ) : (
                          <span className="flex min-w-0 flex-1 items-baseline gap-2">
                            <span
                              className={cn(
                                "truncate",
                                disabled ? "text-subtle-foreground" : "text-foreground",
                                item.description && (!twoColumn || disabled)
                                  ? "max-w-[55%] shrink-0"
                                  : "min-w-0 flex-1",
                              )}
                            >
                              {item.label}
                            </span>
                            {item.description && (
                              <span
                                className={cn(
                                  "min-w-0 flex-1 truncate text-label text-subtle-foreground",
                                  twoColumn && !disabled && "sr-only",
                                )}
                              >
                                {item.description}
                              </span>
                            )}
                          </span>
                        )}
                        {item.rightAdornment ? (
                          <span
                            className="ml-auto shrink-0"
                            {...(item.rightAdornmentInteractive
                              ? {
                                  onClick: stopRowSelection,
                                  onMouseDown: stopRowSelection,
                                  onPointerDown: stopRowSelection,
                                }
                              : null)}
                          >
                            {item.rightAdornment}
                          </span>
                        ) : item.command ? (
                          <span className="ml-auto shrink-0 font-mono text-caption text-subtle-foreground">
                            {item.command}
                          </span>
                        ) : null}
                      </CommandPrimitive.Item>
                    );
                  })}
                </CommandPrimitive.Group>
              ))
            )}
            {footerNote && (
              <div
                data-testid="slash-popup-footer"
                data-tone={footerNote.tone}
                className={cn(
                  "break-inside-avoid px-2 pt-2 pb-1 text-label",
                  footerNote.tone === "error"
                    ? "text-bad"
                    : "text-subtle-foreground",
                )}
              >
                {footerNote.message}
              </div>
            )}
          </CommandPrimitive.List>
          <ScrollEdgeFade edge="top" visible={edges.top} />
          <ScrollEdgeFade edge="bottom" visible={edges.bottom} />
        </div>
        <div
          aria-hidden
          className={inSheet ? "hidden" : "flex shrink-0 items-center gap-4 px-3.5 pt-1 pb-2.5 pointer-coarse:hidden"}
        >
          <KeyHint keys="↑↓" label="move" />
          <KeyHint keys="↵" label="select" />
          <KeyHint keys="esc" label={submode === "main" ? "close" : "back"} />
        </div>
      </CommandPrimitive>
    </div>
  );
}
