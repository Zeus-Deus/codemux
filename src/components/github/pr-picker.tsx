import { useState, useEffect, useRef, useCallback, useMemo } from "react";
import { cn } from "@/lib/utils";
import {
  providerRef,
  resolveProvider,
  type ProviderPresentation,
} from "@/lib/source-control";
import { Search } from "lucide-react";
import { PrStatusIcon, type PrStatusState } from "@/components/github/pr-status-icon";
import { listPullRequests, getGithubPrByPath } from "@/tauri/commands";
import type { PullRequestInfo } from "@/tauri/types";
import { fuzzyMatch } from "@/lib/fuzzy";
import { Eyebrow } from "@/components/ui/eyebrow";
import { Spinner } from "@/components/ui/spinner";

function effectivePrState(pr: PullRequestInfo): PrStatusState {
  const upper = (pr.state ?? "OPEN").toUpperCase();
  if (upper === "MERGED") return "merged";
  if (upper === "CLOSED") return "closed";
  return pr.is_draft ? "draft" : "open";
}

function PrRow({
  pr,
  isFocused,
  provider,
  onSelect,
  onMouseEnter,
}: {
  pr: PullRequestInfo;
  isFocused: boolean;
  provider: ProviderPresentation;
  onSelect: () => void;
  onMouseEnter: () => void;
}) {
  return (
    <div
      role="option"
      aria-selected={isFocused}
      data-state={pr.state.toLowerCase()}
      data-draft={pr.is_draft || undefined}
      className={cn(
        "group/row flex items-center gap-2 px-2 py-1.5 cursor-pointer rounded-sm transition-colors duration-150",
        isFocused ? "bg-sel" : "hover:bg-sel",
      )}
      onClick={onSelect}
      onMouseEnter={onMouseEnter}
    >
      <PrStatusIcon state={effectivePrState(pr)} className="shrink-0" />
      <span className="text-muted-foreground text-label shrink-0 font-mono tabular-nums">
        {providerRef(provider, pr.number)}
      </span>
      <span className="text-body-sm text-foreground truncate min-w-0 flex-1">
        {pr.title}
      </span>
      <span
        className={cn(
          "text-muted-foreground text-caption shrink-0 select-none transition-opacity duration-150",
          isFocused ? "opacity-100" : "opacity-0 group-hover/row:opacity-100",
        )}
      >
        Link ↵
      </span>
    </div>
  );
}

function SkeletonRow() {
  return (
    <div className="flex items-center gap-2 px-2 py-1.5">
      <div className="size-3.5 rounded-full bg-muted motion-safe:animate-pulse shrink-0" />
      <div className="h-3 w-8 rounded-sm bg-muted motion-safe:animate-pulse shrink-0" />
      <div className="h-3 flex-1 rounded-sm bg-muted motion-safe:animate-pulse" />
    </div>
  );
}

export function PrPickerPanel({
  projectPath,
  open,
  providerKind = null,
  onSelect,
  onClose,
}: {
  projectPath: string;
  open: boolean;
  providerKind?: string | null;
  onSelect: (pr: PullRequestInfo) => void;
  onClose: () => void;
}) {
  const provider = resolveProvider(providerKind);
  // Default the list-state filter to "open" — that's overwhelmingly
  // what users want to triage. The search box can dive into closed /
  // merged via fuzzy match if they pulled in earlier; numeric direct
  // input bypasses state entirely.
  const [prs, setPrs] = useState<PullRequestInfo[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [focusIndex, setFocusIndex] = useState(0);
  const [directHit, setDirectHit] = useState<PullRequestInfo | null>(null);
  const [directSearching, setDirectSearching] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    if (!open || !projectPath) return;
    let cancelled = false;

    setLoading(true);
    setError(null);
    setPrs([]);
    setSearch("");
    setFocusIndex(0);
    setDirectHit(null);

    listPullRequests(projectPath, "open")
      .then((result) => {
        if (cancelled) return;
        const sorted = [...result].sort((a, b) => {
          const at = a.updated_at ?? "";
          const bt = b.updated_at ?? "";
          if (at === bt) return a.number - b.number;
          return at < bt ? 1 : -1;
        });
        setPrs(sorted);
        setLoading(false);
      })
      .catch((err) => {
        if (cancelled) return;
        setError(String(err));
        setLoading(false);
      });

    const focusFrame = requestAnimationFrame(() => {
      inputRef.current?.focus();
    });

    return () => {
      cancelled = true;
      cancelAnimationFrame(focusFrame);
    };
  }, [open, projectPath]);

  const filteredPrs = useMemo(() => {
    if (!search.trim()) return prs;
    const q = search.replace(/^[#!]/, "");
    return prs.filter(
      (p) => String(p.number).includes(q) || fuzzyMatch(p.title, q),
    );
  }, [prs, search]);

  const displayPrs = useMemo(() => {
    if (directHit && filteredPrs.length === 0) return [directHit];
    if (directHit && search.trim()) {
      const localNumbers = new Set(filteredPrs.map((p) => p.number));
      if (localNumbers.has(directHit.number)) return filteredPrs;
      return [directHit, ...filteredPrs];
    }
    return filteredPrs;
  }, [filteredPrs, directHit, search]);

  useEffect(() => {
    setFocusIndex(0);
  }, [displayPrs.length]);

  useEffect(() => {
    setDirectHit(null);
    setDirectSearching(false);
    const stripped = search.replace(/^[#!]/, "").trim();
    if (!open || !projectPath || !/^\d+$/.test(stripped)) return;

    let cancelled = false;
    const timer = setTimeout(() => {
      setDirectSearching(true);
      getGithubPrByPath(projectPath, Number.parseInt(stripped, 10))
        .then((pr) => {
          if (!cancelled) setDirectHit(pr);
        })
        .catch(() => {})
        .finally(() => {
          if (!cancelled) setDirectSearching(false);
        });
    }, 300);

    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [open, projectPath, search]);

  const handleSelectPr = useCallback(
    (pr: PullRequestInfo) => {
      onSelect(pr);
      onClose();
    },
    [onSelect, onClose],
  );

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Escape") {
      e.preventDefault();
      e.stopPropagation();
      onClose();
      return;
    }
    if (e.key === "ArrowDown") {
      e.preventDefault();
      setFocusIndex((i) => Math.min(i + 1, displayPrs.length - 1));
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      setFocusIndex((i) => Math.max(i - 1, 0));
    } else if (e.key === "Enter") {
      e.preventDefault();
      if (displayPrs[focusIndex]) {
        handleSelectPr(displayPrs[focusIndex]);
      }
    }
  };

  return (
    <div onKeyDown={handleKeyDown} data-testid="pr-picker-panel">
      <div className="flex items-center justify-between px-3 pt-2.5 pb-1">
        <Eyebrow>
          Open Pull Requests
        </Eyebrow>
      </div>

      <div className="px-2 pb-1.5">
        <div className="flex h-8 items-center gap-1.5 rounded-md border border-line-strong bg-popover px-2.5">
          <Search className="size-3 text-muted-foreground shrink-0" />
          <input
            ref={inputRef}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            placeholder={`Search ${provider.shortNoun}s… (or type a number)`}
            className="flex-1 bg-transparent text-label text-foreground placeholder:text-subtle-foreground outline-none min-w-0"
          />
        </div>
      </div>

      <div className="max-h-[280px] overflow-y-auto px-1 pb-1" role="listbox">
        {loading ? (
          <>
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
            <SkeletonRow />
          </>
        ) : error ? (
          <div className="px-3 py-4 text-center">
            <p className="text-label text-muted-foreground">
              {error.includes("not authenticated") || error.includes("auth")
                ? `Connect ${provider.name} to link ${provider.shortNoun}s`
                : error.includes("not installed")
                  ? `Install ${provider.cliLabel} to link ${provider.shortNoun}s`
                  : `Failed to load ${provider.shortNoun}s`}
            </p>
          </div>
        ) : displayPrs.length === 0 ? (
          <div className="px-3 py-4 text-center text-label text-muted-foreground">
            {search.trim()
              ? `No ${provider.shortNoun}s found`
              : `No open ${provider.shortNoun}s`}
          </div>
        ) : (
          displayPrs.map((pr, idx) => (
            <PrRow
              key={pr.number}
              pr={pr}
              provider={provider}
              isFocused={idx === focusIndex}
              onSelect={() => handleSelectPr(pr)}
              onMouseEnter={() => setFocusIndex(idx)}
            />
          ))
        )}
        {directSearching && displayPrs.length > 0 && (
          <div className="flex items-center justify-center gap-1.5 py-2 text-subtle-foreground text-micro">
            <Spinner className="size-3" />
            Searching…
          </div>
        )}
      </div>
    </div>
  );
}
