/**
 * Small building blocks shared by the Providers page and the provider
 * detail panels (built-in agents, Hermes, custom ACP agents).
 */
import { Circle, CircleAlert, CircleDashed, Copy, KeyRound } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { copyToClipboard, COPY_FAILED_MESSAGE } from "@/lib/clipboard";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { StatusSymbol } from "@/components/ui/status-indicator";

export type StatusTone = "ok" | "warn" | "error" | "off" | "pending";

export interface ProviderStatus {
  tone: StatusTone;
  label: string;
}

/** The symbol for a status: the shared vocabulary where it has a word for
 *  it (Ready is Done, Checking is Working, Not working is Failed), and a
 *  plain mark for the states it does not cover. */
function StatusMark({ status }: { status: ProviderStatus }) {
  switch (status.tone) {
    case "ok":
      return <StatusSymbol status="done" size="sm" labelled={false} />;
    case "pending":
      return <StatusSymbol status="working" size="sm" labelled={false} />;
    case "error":
      return <StatusSymbol status="failed" size="sm" labelled={false} />;
    case "warn":
      return status.label === "Signed out" ? (
        <KeyRound aria-hidden className="size-3 shrink-0" />
      ) : (
        <CircleAlert aria-hidden className="size-3 shrink-0" />
      );
    case "off":
      return status.label === "Off" ? (
        <Circle aria-hidden className="size-3 shrink-0" />
      ) : (
        <CircleDashed aria-hidden className="size-3 shrink-0" />
      );
  }
}

const TONE: Record<StatusTone, string> = {
  ok: "text-ok",
  pending: "text-muted-foreground",
  error: "text-bad",
  warn: "text-muted-foreground",
  off: "text-subtle-foreground",
};

/** A status as symbol plus words: the first phrase ("Ready") in the
 *  status's tone, any detail after it ("Claude Max") quiet. */
export function StatusLine({ status, className }: { status: ProviderStatus; className?: string }) {
  const [word, ...rest] = status.label.split(" · ");
  const detail = rest.join(" · ");
  return (
    <span
      className={cn("inline-flex min-w-0 items-center gap-1.5 text-label", TONE[status.tone], className)}
      title={status.label}
    >
      <StatusMark status={status} />
      <span className={cn("shrink-0", status.tone === "ok" && "font-medium")}>{word}</span>
      {detail && (
        <>
          <span className="sr-only"> · </span>
          <span className="truncate text-subtle-foreground">{detail}</span>
        </>
      )}
    </span>
  );
}

/** One block of a provider's detail panel: a quiet heading, an optional
 *  action on the right, then its content. */
export function DetailSection({
  title,
  description,
  action,
  children,
}: {
  title: string;
  description?: React.ReactNode;
  action?: React.ReactNode;
  children: React.ReactNode;
}) {
  return (
    <section aria-label={title} className="pt-7">
      <div className="flex min-h-7 items-center justify-between gap-3">
        <h4 className="text-caption font-medium text-subtle-foreground">{title}</h4>
        {action}
      </div>
      {description && <p className="mb-2 max-w-prose text-body-sm text-muted-foreground">{description}</p>}
      {children}
    </section>
  );
}

/** A row inside a detail section: an account, a profile, an agent
 *  setting. */
export function DetailRow({ children, className }: { children: React.ReactNode; className?: string }) {
  return (
    <div className={cn("flex min-h-11 items-center gap-3 py-1", className)}>
      {children}
    </div>
  );
}

/** A command the user runs themselves (sign in, install), with Copy. */
export function CommandRow({ command }: { command: string }) {
  return (
    <div className="flex min-h-9 items-center gap-3 rounded-md bg-popover py-1 pr-1.5 pl-3">
      <code className="min-w-0 flex-1 truncate font-mono text-label text-foreground" title={command}>{command}</code>
      <Button
        type="button"
        variant="ghost"
        size="xs"
        onClick={() => {
          void copyToClipboard(command).then((ok) =>
            ok ? toast.success("Copied") : toast.error(COPY_FAILED_MESSAGE),
          );
        }}
      >
        <Copy />
        Copy
      </Button>
    </div>
  );
}

/** Header shared by every provider's detail panel. */
export function DetailHeader({
  logo,
  name,
  tag,
  status,
  version,
  actions,
  enabled,
  onEnabledChange,
  switchDisabled,
  switchTitle,
}: {
  logo: React.ReactNode;
  name: string;
  tag?: string;
  status: ProviderStatus;
  version?: string | null;
  actions?: React.ReactNode;
  enabled?: boolean;
  onEnabledChange?: (enabled: boolean) => void;
  switchDisabled?: boolean;
  switchTitle?: string;
}) {
  return (
    <div data-provider-header className="flex min-h-7 flex-wrap items-center gap-x-3 gap-y-1">
      <span aria-hidden className="flex size-4 shrink-0 items-center justify-center">{logo}</span>
      <div className="flex min-w-0 items-baseline gap-2">
        <h3 className="truncate text-body font-semibold text-foreground">{name}</h3>
        {tag && <span className="shrink-0 text-caption text-subtle-foreground">{tag}</span>}
        {version && <span className="shrink-0 font-mono text-label text-subtle-foreground">{version}</span>}
      </div>
      <span data-provider-status className="sr-only">{status.label}</span>
      <span className="flex-1" />
      {actions}
      {onEnabledChange && (
        <Switch checked={!!enabled} aria-label={`Use ${name}`} title={switchTitle} disabled={switchDisabled} onCheckedChange={onEnabledChange} />
      )}
    </div>
  );
}
