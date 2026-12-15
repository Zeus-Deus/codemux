import type { Ref } from "react";
import { Input } from "@/components/ui/input";
import { KeyHint } from "@/components/ui/key-hint";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";

export function SearchQueryInput({
  inputRef,
  value,
  onChange,
  placeholder,
  loading,
}: {
  inputRef: Ref<HTMLInputElement>;
  value: string;
  onChange: (value: string) => void;
  placeholder: string;
  loading: boolean;
}) {
  return (
    <div className="relative">
      <Input
        ref={inputRef}
        value={value}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="h-9 pr-8 text-body"
      />
      {loading && (
        <Spinner
          label="Searching"
          className="pointer-events-none absolute top-1/2 right-2.5 size-3.5 -translate-y-1/2 text-muted-foreground"
        />
      )}
    </div>
  );
}

export function staleListClass(stale: boolean) {
  return cn(
    "motion-safe:transition-opacity motion-safe:duration-150",
    stale && "opacity-60",
  );
}

export function SearchFooter({ hints }: { hints: Array<{ keys: string; label: string }> }) {
  return (
    <div className="flex h-9 flex-none items-center gap-3.5 px-3.5">
      {hints.map((hint) => (
        <KeyHint key={hint.keys} keys={hint.keys} label={hint.label} />
      ))}
    </div>
  );
}

export function ResultCapNotice({ limit }: { limit: number }) {
  return (
    <p className="px-2 pt-2 pb-1 text-center text-caption text-muted-foreground tabular-nums">
      Showing the first {limit} · refine your query to narrow it down
    </p>
  );
}

export function pathUnderRoot(root: string, path: string): string {
  const prefix = root.endsWith("/") ? root : `${root}/`;
  return root && path.startsWith(prefix) ? path.slice(prefix.length) : path;
}

export function findMatchRange(text: string, query: string): [number, number] | null {
  const needle = query.trim().toLowerCase();
  if (!needle) return null;
  const start = text.toLowerCase().indexOf(needle);
  return start < 0 ? null : [start, start + needle.length];
}

export function MatchHighlight({
  text,
  range,
  className,
}: {
  text: string;
  range: [number, number] | null;
  className: string;
}) {
  if (!range) return <>{text}</>;
  const [start, end] = range;
  if (start < 0 || end <= start || start >= text.length) return <>{text}</>;
  return (
    <>
      {text.slice(0, start)}
      <mark className={className}>{text.slice(start, end)}</mark>
      {text.slice(end)}
    </>
  );
}
