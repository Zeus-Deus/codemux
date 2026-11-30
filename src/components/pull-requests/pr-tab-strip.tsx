import { useState } from "react";
import { ExternalLink, Plus, X } from "lucide-react";

import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Kbd } from "@/components/ui/kbd";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { StatusSymbol, type StatusKind } from "@/components/ui/status-indicator";
import { providerRef, resolveProvider } from "@/lib/source-control";
import { matchesPrSearch, parsePrSearch, rowKey, type PrRow } from "@/lib/pr-overview";

/**
 * Arrow keys walk the open tabs (focus only; Enter or Space switches, so
 * passing over a tab doesn't mount its whole detail), Delete closes.
 */
function onTabKeyDown(
  event: React.KeyboardEvent<HTMLElement>,
  select: () => void,
  close: () => void,
) {
  if (event.target !== event.currentTarget) return;
  if (event.key === "Enter" || event.key === " ") {
    event.preventDefault();
    select();
  } else if (event.key === "Delete" || event.key === "Backspace") {
    event.preventDefault();
    close();
  } else if (event.key === "ArrowLeft" || event.key === "ArrowRight") {
    event.preventDefault();
    const tabs = Array.from(
      event.currentTarget.parentElement?.querySelectorAll<HTMLElement>('[role="tab"]') ?? [],
    );
    const step = event.key === "ArrowRight" ? 1 : -1;
    const index = tabs.indexOf(event.currentTarget);
    tabs[(index + step + tabs.length) % tabs.length]?.focus();
  }
}

const CHECKS_STATUS: Record<string, { kind: StatusKind; word: string }> = {
  failing: { kind: "failed", word: "Checks failing" },
  pending: { kind: "working", word: "Checks running" },
  passing: { kind: "done", word: "Checks passing" },
};

/** The checks verdict as a symbol; nothing when the host has none to give. */
function ChecksSymbol({ checks }: { checks: string | null }) {
  const status = checks ? CHECKS_STATUS[checks] : undefined;
  if (!status) return null;
  return (
    <span title={status.word} className="flex shrink-0">
      <StatusSymbol status={status.kind} size="sm" labelled={false} />
    </span>
  );
}

export interface PrTabStripProps {
  tabs: PrRow[];
  activeKey: string | null;
  /** Everything loaded, for the `+` picker. */
  candidates: PrRow[];
  onSelect: (row: PrRow) => void;
  onClose: (key: string) => void;
  /** Hide the panel; its tabs come back with the next pull request opened. */
  onClosePanel: () => void;
  onOpenInBrowser: () => void;
}

/**
 * The open pull requests, as tabs.
 *
 * Each tab carries its own checks symbol, so two open pull requests tell
 * you their state without being switched to — which is the whole reason
 * to keep more than one open at a time.
 *
 * Page-local: these are what *this session* is working through, not a
 * setting, so they are deliberately not persisted.
 */
export function PrTabStrip({
  tabs,
  activeKey,
  candidates,
  onSelect,
  onClose,
  onClosePanel,
  onOpenInBrowser,
}: PrTabStripProps) {
  const [pickerOpen, setPickerOpen] = useState(false);
  const [query, setQuery] = useState("");

  const openKeys = new Set(tabs.map(rowKey));
  const search = parsePrSearch(query);
  const picks = candidates
    .filter((row) => !openKeys.has(rowKey(row)) && matchesPrSearch(row, search))
    .slice(0, 30);

  return (
    <div
      className="flex h-12 shrink-0 items-center gap-0.5 pl-3 pr-2.5"
      data-testid="pr-tab-strip"
    >
      <div role="tablist" aria-label="Open pull requests" className="contents">
      {tabs.map((row) => {
        const key = rowKey(row);
        const active = key === activeKey;
        const ref = providerRef(resolveProvider(row.providerKind), row.number);
        return (
          <span
            key={key}
            role="tab"
            aria-selected={active}
            aria-label={`${ref} ${row.title}`}
            title={row.title}
            tabIndex={active ? 0 : -1}
            onKeyDown={(event) => onTabKeyDown(event, () => onSelect(row), () => onClose(key))}
            data-testid={`pr-tab-${row.number}`}
            data-active={active}
            onMouseDown={(event) => {
              // Middle click closes, the same as everywhere else tabs
              // exist; it must not also select on the way past.
              if (event.button === 1) {
                event.preventDefault();
                onClose(key);
              }
            }}
            className={cn(
              "group flex h-7 shrink-0 cursor-default items-center gap-1.5 rounded-sm pl-2.5 pr-1.5 transition-colors duration-100",
              active ? "bg-sel" : "hover:bg-sel",
            )}
            onClick={() => onSelect(row)}
          >
            <ChecksSymbol checks={row.checks} />
            <span
              className={cn(
                "font-mono text-caption tabular-nums",
                active ? "font-semibold text-foreground" : "text-muted-foreground",
              )}
            >
              {ref}
            </span>
            <button
              type="button"
              tabIndex={-1}
              aria-label={`Close ${row.number}`}
              data-testid={`pr-tab-close-${row.number}`}
              onClick={(event) => {
                event.stopPropagation();
                onClose(key);
              }}
              className={cn(
                "flex size-4.5 items-center justify-center rounded-sm text-subtle-foreground transition-colors duration-100 hover:text-foreground",
                active ? "visible" : "invisible group-hover:visible group-focus-visible:visible",
              )}
            >
              <X className="size-3" />
            </button>
          </span>
        );
      })}
      </div>

      <Popover open={pickerOpen} onOpenChange={setPickerOpen}>
        <PopoverTrigger asChild>
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label="Open another pull request"
            data-testid="pr-tab-add"
            className="text-subtle-foreground"
          >
            <Plus className="size-3.5" />
          </Button>
        </PopoverTrigger>
        <PopoverContent align="start" className="w-72 p-1.5">
          <input
            autoFocus
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            placeholder="Open a pull request…"
            aria-label="Find a pull request"
            data-testid="pr-tab-picker-search"
            className="h-8 w-full bg-transparent px-2 text-body-sm text-foreground outline-none placeholder:text-subtle-foreground"
          />
          <div className="thin-scrollbar max-h-64 overflow-y-auto">
            {picks.length === 0 ? (
              <p className="px-2 py-2 text-body-sm text-subtle-foreground">
                Everything loaded is already open here.
              </p>
            ) : (
              picks.map((row) => (
                <button
                  key={rowKey(row)}
                  type="button"
                  onClick={() => {
                    onSelect(row);
                    setPickerOpen(false);
                    setQuery("");
                  }}
                  className="flex h-7.5 w-full items-center gap-2 rounded-sm px-2 text-left transition-colors duration-100 hover:bg-sel"
                >
                  <ChecksSymbol checks={row.checks} />
                  <span className="shrink-0 font-mono text-caption text-subtle-foreground">
                    {providerRef(resolveProvider(row.providerKind), row.number)}
                  </span>
                  <span className="min-w-0 flex-1 truncate text-body-sm text-foreground">
                    {row.title}
                  </span>
                </button>
              ))
            )}
          </div>
        </PopoverContent>
      </Popover>

      <span className="flex-1" />

      <Button
        type="button"
        variant="ghost"
        size="icon-sm"
        aria-label="Open in browser"
        title="Open in browser"
        data-testid="pr-tab-open-browser"
        className="text-muted-foreground"
        onClick={onOpenInBrowser}
      >
        <ExternalLink className="size-3.5" />
      </Button>
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label="Close panel"
        title="Close (Esc)"
        data-testid="pr-panel-close"
        className="text-muted-foreground"
        onClick={onClosePanel}
      >
        <X className="size-3.5" />
        <Kbd>Esc</Kbd>
      </Button>
    </div>
  );
}
