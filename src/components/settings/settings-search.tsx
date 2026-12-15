import { Kbd } from "@/components/ui/kbd";
import { useId, useLayoutEffect, useMemo, useRef, useState } from "react";
import { Search, X } from "lucide-react";

import { Eyebrow } from "@/components/ui/eyebrow";
import { cn } from "@/lib/utils";
import {
  searchSettings,
  splitHighlight,
  type SettingsSearchGroup,
  type SettingsSearchResult,
} from "@/lib/settings-search";
import { settingsPageFor } from "@/lib/settings-sections";

const FLASH_MS = 1_600;
const NAV_SCROLL_MARGIN = 12;

function keepInView(scroller: HTMLElement, row: HTMLElement) {
  const box = scroller.getBoundingClientRect();
  const rect = row.getBoundingClientRect();
  if (rect.top < box.top) {
    scroller.scrollTop -= box.top - rect.top + NAV_SCROLL_MARGIN;
  } else if (rect.bottom > box.bottom) {
    scroller.scrollTop += rect.bottom - box.bottom + NAV_SCROLL_MARGIN;
  }
}

export function SettingsNavSearch({
  agentChatEnabled,
  signedIn,
  activePage,
  inputRef,
  onNavigate,
  children,
}: {
  agentChatEnabled: boolean;
  signedIn: boolean;
  activePage: string;
  inputRef: React.RefObject<HTMLInputElement | null>;
  onNavigate: (result: SettingsSearchResult) => void;
  children: React.ReactNode;
}) {
  const [query, setQuery] = useState("");
  const [activeIndex, setActiveIndex] = useState(0);
  const listId = useId();
  const scrollerRef = useRef<HTMLDivElement>(null);

  const groups = useMemo(
    () => searchSettings(query, agentChatEnabled, signedIn),
    [query, agentChatEnabled, signedIn],
  );
  const results = useMemo(() => groups.flatMap((g) => g.results), [groups]);
  const searching = query.trim() !== "";
  const active = Math.min(activeIndex, Math.max(results.length - 1, 0));

  useLayoutEffect(() => {
    const scroller = scrollerRef.current;
    if (searching || !scroller) return;
    const row = scroller.querySelector<HTMLElement>('[aria-current="page"]');
    if (row) keepInView(scroller, row);
  }, [activePage, searching]);

  const go = (result: SettingsSearchResult | undefined) => {
    if (!result) return;
    setQuery("");
    setActiveIndex(0);
    onNavigate(result);
  };

  const onKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "ArrowDown" || e.key === "ArrowUp") {
      if (results.length === 0) return;
      e.preventDefault();
      const step = e.key === "ArrowDown" ? 1 : -1;
      setActiveIndex((active + step + results.length) % results.length);
    } else if (e.key === "Enter") {
      e.preventDefault();
      go(results[active]);
    } else if (e.key === "Escape" && searching) {
      e.stopPropagation();
      setQuery("");
      setActiveIndex(0);
    }
  };

  let index = -1;
  return (
    <>
      <div className="shrink-0 px-2.5 pt-1 pb-3.5">
        <div className="relative">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
          <input
            autoCapitalize="none"
            autoCorrect="off"
            enterKeyHint="search"
            ref={inputRef}
            type="text"
            role="combobox"
            aria-label="Search settings"
            aria-expanded={searching}
            aria-controls={listId}
            aria-activedescendant={searching && results.length > 0 ? `${listId}-${active}` : undefined}
            aria-autocomplete="list"
            placeholder="Search settings"
            value={query}
            onChange={(e) => {
              setQuery(e.target.value);
              setActiveIndex(0);
            }}
            onKeyDown={onKeyDown}
            spellCheck={false}
            className="h-8.5 w-full rounded-md border border-line-strong bg-popover pr-8 pl-8 text-body-sm text-foreground transition-colors duration-100 outline-none placeholder:text-subtle-foreground focus-visible:border-ring focus-visible:ring-2 focus-visible:ring-focus-ring"
          />
          {searching ? (
            <button
              type="button"
              aria-label="Clear search"
              onClick={() => {
                setQuery("");
                inputRef.current?.focus();
              }}
              className="absolute top-1/2 right-1.5 flex size-5.5 -translate-y-1/2 items-center justify-center rounded-sm text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
            >
              <X className="size-3" />
            </button>
          ) : (
            <Kbd className="absolute top-1/2 right-2 -translate-y-1/2">/</Kbd>
          )}
        </div>
      </div>

      <div ref={scrollerRef} className="min-h-0 flex-1 overflow-y-auto pb-4 thin-scrollbar">
        {!searching ? (
          children
        ) : groups.length === 0 ? (
          <p className="px-4 text-body-sm text-subtle-foreground" role="status">
            No settings match “{query.trim()}”.
          </p>
        ) : (
          <div id={listId} role="listbox" aria-label="Settings search results" className="space-y-4 pt-0.5">
            {groups.map((group) => (
              <div key={group.section} role="group" aria-label={group.sectionLabel}>
                <Eyebrow className="px-4 pb-1">{searchGroupTitle(group, agentChatEnabled)}</Eyebrow>
                <div className="space-y-px px-2">
                  {group.results.map((result) => {
                    index += 1;
                    const selected = index === active;
                    const optionIndex = index;
                    return (
                      <div
                        key={`${result.section}:${result.anchor ?? ""}`}
                        id={`${listId}-${optionIndex}`}
                        role="option"
                        aria-selected={selected}
                        onMouseDown={(e) => e.preventDefault()}
                        onMouseMove={() => setActiveIndex(optionIndex)}
                        onClick={() => go(result)}
                        className={cn(
                          "flex min-h-8 cursor-pointer items-center gap-2 rounded-control px-2 py-1.5 text-body-sm transition-colors duration-100",
                          selected ? "bg-sel text-foreground" : "text-muted-foreground",
                        )}
                      >
                        <span className="min-w-0 flex-1 leading-snug break-words">
                          <Highlighted text={result.label} query={query} />
                          {result.matchedKeyword && (
                            <span className="block text-caption text-subtle-foreground">
                              Matches <Highlighted text={result.matchedKeyword} query={query} />
                            </span>
                          )}
                        </span>
                        {result.anchor === null && (
                          <span className="shrink-0 self-start pt-px text-caption text-subtle-foreground">
                            Page
                          </span>
                        )}
                        {selected && (
                          <Kbd aria-hidden className="self-start">
                            ↵
                          </Kbd>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
    </>
  );
}

function searchGroupTitle(group: SettingsSearchGroup, agentChatEnabled: boolean): string {
  const page = settingsPageFor(group.section, agentChatEnabled);
  if (!page || page.sections.length < 2) return group.sectionLabel;
  return `${page.label} › ${group.sectionLabel}`;
}

function Highlighted({ text, query }: { text: string; query: string }) {
  return (
    <>
      {splitHighlight(text, query).map((part, i) =>
        i % 2 === 1 ? (
          <mark key={i} className="bg-transparent font-semibold text-foreground">
            {part}
          </mark>
        ) : (
          part
        ),
      )}
    </>
  );
}

export function revealSettingsAnchor(root: HTMLElement, label: string): boolean {
  const target = Array.from(root.querySelectorAll<HTMLElement>("*")).find(
    (el) => el.childElementCount === 0 && el.textContent?.trim() === label,
  );
  if (!target) return false;
  const row = target.closest<HTMLElement>("[data-settings-row]") ?? target.parentElement ?? target;
  const reduceMotion = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
  row.scrollIntoView?.({ block: "center", behavior: reduceMotion ? "auto" : "smooth" });
  row.setAttribute("data-settings-flash", "");
  window.setTimeout(() => row.removeAttribute("data-settings-flash"), FLASH_MS);
  return true;
}
