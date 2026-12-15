import { Command as CommandPrimitive } from "cmdk";
import { memo, useCallback, useLayoutEffect, useMemo, useRef, type SyntheticEvent } from "react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { ScrollEdgeFade, useScrollEdges } from "@/components/ui/scroll-edge-fade";
import { cn } from "@/lib/utils";
import { CommandSourceIcon } from "./CommandSourceIcon";
import { Kbd } from "@/components/ui/kbd";
import {
  COMMAND_MENU_GROUP_HEADING,
  COMMAND_MENU_ICON,
  COMMAND_MENU_ROW,
  COMMAND_MENU_SURFACE,
  commandGroupLabel,
} from "./command-menu-styles";
import { useRoomAbove } from "./command-menu-room";
import { usePopupHighlight, type PopupHighlightStore } from "./popup-highlight-store";
import {
  groupSlashItems,
  type SlashCommandItem,
} from "@/lib/agent-chat/slash-commands";

export type HighlightSource = "pointer" | "list";

export interface SlashCommandFooterNote {
  tone: "muted" | "error";
  message: string;
}

interface Props {
  items: SlashCommandItem[];
  highlightedId: string | null;
  onHighlightChange: (id: string, source: HighlightSource) => void;
  onSelect: (item: SlashCommandItem) => void;
  open: boolean;
  footerNote?: SlashCommandFooterNote | null;
}

const stopRowSelection = (event: SyntheticEvent) => event.stopPropagation();

export function SlashCommandPopup({
  items,
  highlightedId,
  onHighlightChange,
  onSelect,
  open,
  footerNote = null,
}: Props) {
  const listRef = useRef<HTMLDivElement | null>(null);
  const viewportRef = useRef<HTMLElement | null>(null);
  const edges = useScrollEdges(viewportRef, open);
  const setListRef = useCallback((node: HTMLDivElement | null) => {
    listRef.current = node;
    viewportRef.current = node?.closest<HTMLElement>("[data-slot=scroll-area-viewport]") ?? null;
  }, []);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const room = useRoomAbove(rootRef, open);
  const pointerHighlightRef = useRef<string | null>(null);
  const pointerPositionRef = useRef<{ x: number; y: number } | null>(null);
  const selectRef = useRef(onSelect);
  selectRef.current = onSelect;
  const selectItem = useCallback((item: SlashCommandItem) => selectRef.current(item), []);

  useLayoutEffect(() => {
    if (!open || !highlightedId) return;
    if (pointerHighlightRef.current === highlightedId) {
      pointerHighlightRef.current = null;
      return;
    }
    pointerHighlightRef.current = null;
    const list = listRef.current;
    const viewport = list?.closest<HTMLElement>("[data-slot=scroll-area-viewport]");
    const target = list?.querySelector<HTMLElement>(
      `[data-testid="slash-item-${CSS.escape(highlightedId)}"]`,
    );
    if (!viewport || !target) return;
    const bounds = viewport.getBoundingClientRect();
    const row = target.getBoundingClientRect();
    const style = getComputedStyle(viewport);
    const top = bounds.top + (parseFloat(style.scrollPaddingTop) || 0);
    const bottom = bounds.bottom - (parseFloat(style.scrollPaddingBottom) || 0);
    if (row.top < top) viewport.scrollTop += row.top - top;
    else if (row.bottom > bottom) viewport.scrollTop += row.bottom - bottom;
  }, [highlightedId, open]);

  // Keep the scroll area out of highlight moves: cmdk's store updates only the
  // two affected rows, so held arrow keys stay cheap in WebKitGTK.
  const list = useMemo(
    () => (
      <>
        <ScrollArea
          type="always"
          className={cn(
            "flex max-h-80 min-h-0 w-full flex-col",
            "[&>[data-slot=scroll-area-viewport]]:min-h-0",
            "[&>[data-slot=scroll-area-viewport]]:max-h-80",
            "[&>[data-slot=scroll-area-viewport]]:overscroll-contain",
            "[&>[data-slot=scroll-area-viewport]]:scroll-py-5",
            // Radix's viewport wraps children in a `display: table;
            // min-width: 100%` div (inline styles). A table box is
            // shrink-to-fit, so any row wider than the popup — a long
            // chat title plus its provider/timestamp adornment —
            // stretches the table past 100% and gets clipped by the
            // wrapper's `overflow-hidden` instead of truncating.
            // Forcing the wrapper back to a plain full-width block
            // gives `truncate` a definite width to work against.
            // `!` is required: these override inline styles.
            "[&>[data-slot=scroll-area-viewport]>div]:!block",
            "[&>[data-slot=scroll-area-viewport]>div]:!w-full",
            "[&>[data-slot=scroll-area-viewport]>div]:!min-w-0",
            "[&_[data-slot=scroll-area-scrollbar]]:w-2",
            "[&_[data-slot=scroll-area-thumb]]:bg-line-strong",
            "[&_[data-slot=scroll-area-thumb]]:hover:bg-subtle-foreground",
          )}
        >
          <CommandPrimitive.List
            ref={setListRef}
            className="outline-none"
          >
          <CommandRows items={items} onSelect={selectItem} />
          {footerNote && (
            <div
              data-testid="slash-popup-footer"
              data-tone={footerNote.tone}
              className={cn(
                "px-3.5 pt-1 pb-2.5 text-label",
                footerNote.tone === "error"
                  ? "text-bad"
                  : "text-subtle-foreground",
              )}
            >
              {footerNote.message}
            </div>
          )}
          </CommandPrimitive.List>
        </ScrollArea>
      </>
    ),
    [items, footerNote, selectItem, setListRef],
  );

  if (!open) return null;

  return (
    <div
      ref={rootRef}
      data-testid="slash-command-popup"
      style={room === undefined ? undefined : { maxHeight: room }}
      className={cn(
        "absolute bottom-full left-0 right-0 mb-2 z-50 flex flex-col overflow-hidden",
        COMMAND_MENU_SURFACE,
      )}
      onPointerLeave={() => {
        pointerPositionRef.current = null;
      }}
      onPointerMove={(event) => {
        if (event.buttons !== 0) return;
        const previous = pointerPositionRef.current;
        const position = { x: event.clientX, y: event.clientY };
        pointerPositionRef.current = position;
        if (previous?.x === position.x && previous.y === position.y) return;
        const row = (event.target as HTMLElement).closest<HTMLElement>("[cmdk-item]");
        const id = row?.getAttribute("data-value");
        if (!id || row?.getAttribute("aria-disabled") === "true") return;
        pointerHighlightRef.current = id;
        onHighlightChange(id, "pointer");
      }}
      // Pointer events live on the popup itself; the textarea keeps
      // focus, so cmdk never gets keyboard input — the parent drives
      // highlight via the `value` prop.
      //
      // EXCEPTION: when the user clicks anywhere inside the
      // `ScrollArea` scrollbar (track or thumb), we skip
      // `preventDefault` so Radix's drag handling actually works.
      // Without this exception, mousedown on the thumb is cancelled
      // and the scrollbar can't be dragged — clicks on the track
      // also misbehave (they end up jumping to extremes because
      // Radix's offset calc reads stale pointer coords). We still
      // preventDefault for everything else to keep the textarea
      // focused.
      onMouseDown={(e) => {
        const target = e.target as HTMLElement | null;
        if (
          target &&
          (target.closest("[data-slot=scroll-area-scrollbar]") ||
            target.closest("[data-slot=scroll-area-thumb]"))
        ) {
          return;
        }
        e.preventDefault();
      }}
    >
      <CommandPrimitive
        shouldFilter={false}
        value={highlightedId ?? ""}
        disablePointerSelection
        onValueChange={(id) => {
          if (id) onHighlightChange(id, "list");
        }}
        className="flex min-h-0 flex-col text-popover-foreground"
      >
        <div className="relative flex min-h-0 flex-col">
          {list}
          <ScrollEdgeFade edge="top" visible={edges.top} />
          <ScrollEdgeFade edge="bottom" visible={edges.bottom} />
        </div>
        {items.find((item) => item.id === highlightedId)?.identity && <div data-testid="slash-item-source" className="shrink-0 px-3.5 pt-1 pb-2.5 text-label text-subtle-foreground">
          {items.find((item) => item.id === highlightedId)?.identity?.label}
        </div>}
      </CommandPrimitive>
    </div>
  );
}

export function StoreSlashCommandPopup({
  highlight,
  ...props
}: Omit<Props, "highlightedId"> & { highlight: PopupHighlightStore }) {
  return <SlashCommandPopup {...props} highlightedId={usePopupHighlight(highlight)} />;
}

const CommandRows = memo(function CommandRows({ items, onSelect }: Pick<Props, "items" | "onSelect">) {
  const groups = groupSlashItems(items);
  return (
    <>
      {items.length === 0 ? (
            <div className="px-3 py-4 text-center text-label text-muted-foreground">
              No commands match
            </div>
          ) : (
            groups.map(({ group, items: groupItems }) => (
              <CommandPrimitive.Group
                key={group}
                heading={commandGroupLabel(group)}
                className={cn("p-1.5 pb-0 last:pb-1.5", COMMAND_MENU_GROUP_HEADING)}
              >
                {groupItems.map((item) => {
                  const Icon = item.icon;
                  const disabled = item.disabled === true;
                  const isSlashCommand = !item.stacked && /^[/$]/.test(item.command);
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
                      data-slash-command={isSlashCommand && !item.rightAdornment || undefined}
                      data-disabled={disabled || undefined}
                      className={cn(
                        COMMAND_MENU_ROW,
                        item.stacked ? "py-1.5" : "h-8",
                        disabled && "cursor-not-allowed text-subtle-foreground",
                      )}
                    >
                      {item.identity ? <CommandSourceIcon identity={item.identity} /> : Icon && (
                        <span
                          className={cn(
                            "flex w-3.5 shrink-0 items-center",
                            item.stacked && "h-5 self-start",
                          )}
                        >
                        <Icon
                          className={cn(
                            "size-3.5 shrink-0",
                            item.iconClassName ?? COMMAND_MENU_ICON,
                          )}
                          aria-hidden
                        />
                        </span>
                      )}
                      {item.stacked ? (
                        <span className="min-w-0 flex-1">
                          <span className={cn("block truncate", disabled ? "text-subtle-foreground" : "text-foreground")}>
                            {item.label}
                          </span>
                          {item.description && (
                            <span className="mt-0.5 block truncate text-label leading-4 text-subtle-foreground">
                              {item.description}
                            </span>
                          )}
                        </span>
                      ) : isSlashCommand ? (
                        <>
                      <span
                        data-command-name
                        className={cn(
                          "w-24 shrink-0 truncate font-mono text-label",
                          disabled ? "text-subtle-foreground" : "text-foreground",
                        )}
                        title={item.command}
                      >
                        {item.command}
                      </span>
                      {item.argumentHint &&
                        item.description !==
                          `${item.command} ${item.argumentHint}` && (
                          <span data-command-arguments className="shrink-0 truncate font-mono text-label text-subtle-foreground">
                            {item.argumentHint}
                          </span>
                        )}
                      <span
                        data-command-description
                        className="min-w-0 flex-1 truncate text-subtle-foreground group-data-[selected=true]/row:text-muted-foreground"
                        title={item.label}
                      >
                        {item.description || item.label}
                      </span>
                        </>
                      ) : (
                        <>
                      <span className={cn("max-w-[40%] shrink-0 truncate", disabled ? "text-subtle-foreground" : "text-foreground")} title={item.label}>{item.label}</span>
                      {item.argumentHint &&
                        item.description !==
                          `${item.command} ${item.argumentHint}` && (
                          <span className="truncate font-mono text-label text-subtle-foreground">
                            {item.argumentHint}
                          </span>
                        )}
                      {item.description && (
                        <span className="min-w-0 flex-1 truncate text-label text-subtle-foreground">
                          {item.description}
                        </span>
                      )}
                        </>
                      )}
                      {item.rightAdornment ? (
                        <span
                          className={cn(
                            "ml-auto",
                            item.stacked && "shrink-0 self-stretch",
                          )}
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
                      ) : isSlashCommand ? (
                        <Kbd aria-hidden className="ml-auto hidden group-data-[selected=true]/row:inline-flex pointer-coarse:hidden!">
                          ↵
                        </Kbd>
                      ) : (
                        <span className="ml-auto max-w-[30%] shrink-0 truncate font-mono text-caption text-subtle-foreground" title={item.command}>
                          {item.command}
                        </span>
                      )}
                    </CommandPrimitive.Item>
                  );
                })}
              </CommandPrimitive.Group>
            ))
          )}
    </>
  );
});
