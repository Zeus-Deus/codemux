import type { ComponentProps, ReactNode } from "react";
import { Ban, Check, Clock, X } from "lucide-react";

import { Spinner } from "@/components/ui/spinner";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { cn } from "@/lib/utils";

/**
 * One pattern for everything the agent asks the person: a permission
 * request, a plan to accept, a question. A title with the needs-you
 * symbol, whatever the person must read, then the choices. Once it is
 * answered the whole thing shrinks to a single quiet line.
 */
export function AskSection({
  className,
  ...props
}: ComponentProps<"section">) {
  return (
    <section
      data-slot="ask"
      className={cn("flex min-w-0 flex-col gap-3", className)}
      {...props}
    />
  );
}

/** The small line above a title: what kind of ask, and progress through a set. */
export function AskEyebrow({
  children,
  trailing,
  className,
}: {
  children: ReactNode;
  trailing?: ReactNode;
  className?: string;
}) {
  return (
    <div
      className={cn(
        "flex items-baseline gap-2 text-caption text-subtle-foreground",
        className,
      )}
    >
      <span className="min-w-0 flex-1 truncate font-medium">{children}</span>
      {trailing != null ? <span className="shrink-0 tabular-nums">{trailing}</span> : null}
    </div>
  );
}

/** The question itself: the needs-you symbol and a lead-sized line. */
export function AskTitle({
  children,
  className,
  id,
}: {
  children: ReactNode;
  className?: string;
  id?: string;
}) {
  return (
    <p
      className={cn(
        "flex min-w-0 gap-2.25 text-lead font-semibold leading-snug text-foreground",
        className,
      )}
    >
      <StatusSymbol status="needs-you" className="mt-1 size-3.75" />
      <span id={id} className="min-w-0 break-words">
        {children}
      </span>
    </p>
  );
}

/** The row of choices under an ask. */
export function AskActions({
  className,
  ...props
}: ComponentProps<"div">) {
  return (
    <div
      data-slot="ask-actions"
      className={cn("flex flex-wrap items-center gap-2", className)}
      {...props}
    />
  );
}

export type AskOutcome = "allowed" | "denied" | "cancelled" | "pending" | "done" | "info" | "needs-you";

const OUTCOME_ICON: Record<Exclude<AskOutcome, "pending" | "info" | "needs-you">, ReactNode> = {
  allowed: <Check className="size-3 text-ok" aria-hidden />,
  done: <Check className="size-3 text-ok" aria-hidden />,
  denied: <X className="size-3 text-bad" aria-hidden />,
  cancelled: <Ban className="size-3 text-subtle-foreground" aria-hidden />,
};

/**
 * What an answered ask leaves behind: one quiet line, icon and words. The
 * outcome decides the icon; the words always say it too.
 */
export function AskResolvedLine({
  outcome,
  children,
  className,
  ...props
}: ComponentProps<"div"> & { outcome: AskOutcome }) {
  return (
    <div
      data-slot="ask-resolved"
      data-outcome={outcome}
      className={cn(
        "flex min-h-6 min-w-0 items-center gap-2.5 text-label text-subtle-foreground",
        className,
      )}
      {...props}
    >
      <span className="flex size-3 shrink-0 items-center justify-center">
        {outcome === "pending" ? (
          <Spinner className="size-3" aria-hidden />
        ) : outcome === "needs-you" ? (
          <StatusSymbol status="needs-you" size="sm" labelled={false} />
        ) : outcome === "info" ? (
          <Clock className="size-3" aria-hidden />
        ) : (
          OUTCOME_ICON[outcome]
        )}
      </span>
      <span className="min-w-0 select-text break-words">{children}</span>
    </div>
  );
}

/** The optional reason a denial carries back to the agent. */
export function DenyReasonField({
  value,
  onChange,
  autoFocus,
  onEscape,
}: {
  value: string;
  onChange: (value: string) => void;
  autoFocus?: boolean;
  onEscape?: () => void;
}) {
  return (
    <textarea
      autoFocus={autoFocus}
      value={value}
      onChange={(e) => onChange(e.target.value)}
      onKeyDown={
        onEscape
          ? (e) => {
              if (e.key === "Escape") {
                e.preventDefault();
                onEscape();
              }
            }
          : undefined
      }
      aria-label="Reason for denying, optional"
      placeholder="Reason (optional)"
      className="block w-full resize-none rounded-md border border-line-strong bg-popover px-2.5 py-2 text-body text-foreground outline-none transition-colors duration-100 placeholder:text-subtle-foreground focus-visible:border-ring"
      rows={2}
    />
  );
}
