import { ProviderLogo, providerLabel } from "@/components/chat/provider-logo";
import { cn } from "@/lib/utils";
import type { AgentChatProviderKind } from "@/tauri/types";

const SIZE = {
  sm: { logo: "size-3", cutout: "size-4 -ml-1" },
  default: { logo: "size-3.5", cutout: "size-4.5 -ml-1.25" },
} as const;

interface ProviderLogoStackProps {
  /** Providers in the order they were used; the last is the current one and
   *  is drawn on top. Repeats are dropped, keeping the latest position. */
  providers: readonly AgentChatProviderKind[];
  size?: keyof typeof SIZE;
  className?: string;
}

/**
 * The official provider logos for a workspace or chat, overlapping slightly
 * when there is more than one. Each logo after the first sits in a small
 * cut-out disc of the surface behind it, so the overlap stays legible; set
 * `--logo-stack-surface` when the stack sits on something other than the
 * panel (rows in the sidebar get the sidebar automatically). White-only
 * marks flip on light themes through `ProviderLogo`.
 */
export function ProviderLogoStack({ providers, size = "default", className }: ProviderLogoStackProps) {
  const ordered = providers.filter((provider, index) => providers.lastIndexOf(provider) === index);
  if (ordered.length === 0) return null;
  const metrics = SIZE[size];
  return (
    <span
      role="img"
      aria-label={ordered.map(providerLabel).join(", ")}
      data-slot="provider-logo-stack"
      className={cn("inline-flex shrink-0 items-center", className)}
    >
      {ordered.map((provider, index) =>
        index === 0 ? (
          <span key={provider} aria-hidden className="inline-flex">
            <ProviderLogo provider={provider} className={metrics.logo} />
          </span>
        ) : (
          <span
            key={provider}
            aria-hidden
            className={cn(
              "inline-flex items-center justify-center rounded-full bg-[var(--logo-stack-surface,var(--background))]",
              metrics.cutout,
            )}
          >
            <ProviderLogo provider={provider} className={metrics.logo} />
          </span>
        ),
      )}
    </span>
  );
}
