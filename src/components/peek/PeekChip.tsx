import type { ComponentType } from "react";
import { host } from "@/sdk/host";
import { useBrowserPeekStore, type PeekStatusKind } from "@/stores/browser-peek-store";
import { useContributions } from "@/contrib/react/use-contributions";
import { PEEK_AREA } from "@/sdk/areas";
import { PeekStatus } from "./PeekStatus";

export function PeekChip({ peekId, label, icon: Icon, status }: {
  peekId: string;
  label: string;
  icon?: ComponentType<{ className?: string }>;
  status?: PeekStatusKind;
}) {
  const items = useContributions(PEEK_AREA);
  const open = useBrowserPeekStore((s) => s.pluginPeek?.id === peekId);
  if (!items.some((c) => c.id === peekId && c.render)) return null;
  return <button type="button" aria-label={`View ${label} preview`} aria-pressed={open}
    onPointerDown={(e) => e.stopPropagation()}
    onClick={() => host.peek.toggle(peekId)}
    className="inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-sm px-1.5 text-label font-semibold text-status-remote transition-colors duration-100 hover:bg-sel focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-status-remote/50">
    {Icon && <Icon className="size-3.5" />}
    {status && <PeekStatus status={status} />}
    {label}
  </button>;
}
