import { useCallback, useEffect, useRef, useState, type KeyboardEvent } from "react";
import { CaseSensitive, ChevronDown, ChevronUp, Regex, Search, X } from "lucide-react";
import type { ISearchOptions, SearchAddon } from "@xterm/addon-search";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

type TerminalSearch = Pick<
  SearchAddon,
  "findNext" | "findPrevious" | "clearDecorations" | "onDidChangeResults"
>;

interface Props {
  search: TerminalSearch;
  /** Bumped each time the find shortcut fires, so a second press re-selects
   *  the query instead of doing nothing. */
  focusToken: number;
  onClose: () => void;
}

// Outlines are DOM styles, so they can follow the theme token. The overview
// ruler fields are required by the addon but unused: the terminal has no ruler.
const DECORATIONS: NonNullable<ISearchOptions["decorations"]> = {
  matchBorder: "color-mix(in oklab, var(--accent-ember) 55%, transparent)",
  activeMatchBorder: "var(--accent-ember)",
  matchOverviewRuler: "transparent",
  activeMatchColorOverviewRuler: "transparent",
};

/** Find-in-scrollback bar anchored to the top-right of a terminal pane. */
export function TerminalFindBar({ search, focusToken, onClose }: Props) {
  const inputRef = useRef<HTMLInputElement>(null);
  const [query, setQuery] = useState("");
  const [caseSensitive, setCaseSensitive] = useState(false);
  const [regex, setRegex] = useState(false);
  const [invalid, setInvalid] = useState(false);
  const [results, setResults] = useState<{ index: number; count: number } | null>(null);
  // The case/regex mode of the last search sent to the addon. See run().
  const lastModeRef = useRef<{ caseSensitive: boolean; regex: boolean } | null>(null);

  useEffect(() => {
    const input = inputRef.current;
    input?.focus();
    input?.select();
  }, [focusToken]);

  useEffect(() => {
    const sub = search.onDidChangeResults(({ resultIndex, resultCount }) =>
      setResults({ index: resultIndex, count: resultCount }),
    );
    return () => sub.dispose();
  }, [search]);

  const run = useCallback(
    (direction: "next" | "previous", incremental: boolean) => {
      if (!query) {
        search.clearDecorations();
        lastModeRef.current = null;
        setResults(null);
        setInvalid(false);
        return;
      }
      // @xterm/addon-search 0.16 stores the new options before checking
      // whether they changed, so toggling case or regex with the same query
      // never re-highlights or recounts. Clearing drops its cached term, which
      // forces a fresh highlight pass.
      const lastMode = lastModeRef.current;
      if (lastMode && (lastMode.caseSensitive !== caseSensitive || lastMode.regex !== regex)) {
        search.clearDecorations();
      }
      lastModeRef.current = { caseSensitive, regex };
      const options: ISearchOptions = {
        caseSensitive,
        regex,
        incremental,
        decorations: DECORATIONS,
      };
      try {
        if (direction === "next") search.findNext(query, options);
        else search.findPrevious(query, options);
        setInvalid(false);
      } catch {
        // An unfinished regular expression while typing.
        search.clearDecorations();
        setResults(null);
        setInvalid(true);
      }
    },
    [caseSensitive, query, regex, search],
  );

  // Re-run as the query or its options change, extending the current match
  // rather than jumping past it.
  useEffect(() => {
    run("next", true);
  }, [run]);

  const onInputKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      event.preventDefault();
      run(event.shiftKey ? "previous" : "next", false);
    }
  };

  // On the bar rather than the input, so Escape still closes it after a
  // toggle or arrow button took focus.
  const onBarKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    if (event.key === "Escape") {
      event.preventDefault();
      event.stopPropagation();
      onClose();
    }
  };

  const status = invalid
    ? "Invalid pattern"
    : !query || !results
      ? ""
      : results.count === 0
        ? "No results"
        : `${results.index >= 0 ? results.index + 1 : "?"}/${results.count}`;

  return (
    <div
      role="search"
      aria-label="Find in terminal"
      onKeyDown={onBarKeyDown}
      className="absolute right-3 top-2 z-10 flex h-9 items-center gap-0.5 rounded-lg bg-popover pr-1.5 pl-2.5 text-popover-foreground shadow-float has-[input:focus]:ring-1 has-[input:focus]:ring-muted-foreground motion-safe:animate-in motion-safe:fade-in motion-safe:slide-in-from-top-1 motion-safe:duration-150"
    >
      <Search className="mr-1 size-3.5 shrink-0 text-subtle-foreground" aria-hidden />
      <input
        ref={inputRef}
        value={query}
        onChange={(event) => setQuery(event.target.value)}
        onKeyDown={onInputKeyDown}
        placeholder="Find"
        aria-label="Find in terminal"
        aria-invalid={invalid || undefined}
        spellCheck={false}
        className="h-6 w-40 min-w-0 bg-transparent text-body-sm outline-none placeholder:text-subtle-foreground aria-invalid:text-bad"
      />
      <span
        aria-live="polite"
        className={cn(
          "mr-1 min-w-12 text-right text-label tabular-nums text-subtle-foreground",
          invalid && "text-bad",
        )}
      >
        {status}
      </span>
      <Button
        variant="ghost"
        size="icon-xs"
        title="Match case"
        aria-label="Match case"
        aria-pressed={caseSensitive}
        onClick={() => setCaseSensitive((value) => !value)}
        className={cn(caseSensitive && "bg-sel text-foreground")}
      >
        <CaseSensitive className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        title="Use regular expression"
        aria-label="Use regular expression"
        aria-pressed={regex}
        onClick={() => setRegex((value) => !value)}
        className={cn(regex && "bg-sel text-foreground")}
      >
        <Regex className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        title="Previous match (Shift+Enter)"
        aria-label="Previous match"
        disabled={!query || invalid}
        onClick={() => run("previous", false)}
      >
        <ChevronUp className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        title="Next match (Enter)"
        aria-label="Next match"
        disabled={!query || invalid}
        onClick={() => run("next", false)}
      >
        <ChevronDown className="size-3.5" />
      </Button>
      <Button
        variant="ghost"
        size="icon-xs"
        title="Close (Escape)"
        aria-label="Close find"
        onClick={onClose}
      >
        <X className="size-3.5" />
      </Button>
    </div>
  );
}
