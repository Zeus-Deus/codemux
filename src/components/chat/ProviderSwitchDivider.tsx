import { ArrowRight, Split } from "lucide-react";

import {
  endpointLabel,
  handoffLabel,
  modelLabel,
} from "@/lib/agent-chat/provider-switch";
import type { ProviderSwitchItem } from "@/lib/agent-chat/types";
import {
  selectCapabilities,
  selectModel,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";
import type { AgentChatProviderKind } from "@/tauri/types";
import { cn } from "@/lib/utils";

import { ProviderLogo } from "./provider-logo";

function useModelLabel(provider: AgentChatProviderKind, model: string | null) {
  const label = useProviderCapabilities(
    (state) => selectModel(selectCapabilities(state, provider), model)?.label,
  );
  return modelLabel(model, label);
}

function Endpoint({
  provider,
  label,
  current = false,
}: {
  provider: AgentChatProviderKind;
  label: string;
  current?: boolean;
}) {
  return (
    <span
      className={cn(
        "inline-flex min-w-0 items-center gap-1.5",
        current && "font-medium text-foreground",
      )}
    >
      <ProviderLogo
        provider={provider}
        className={cn("size-3.25 shrink-0", !current && "opacity-70")}
      />
      <span className="truncate">{label}</span>
    </span>
  );
}

/**
 * Where a chat moved to another provider in place: a quiet hairline
 * divider, "Claude · Opus 4.8 → Codex · GPT-5.5 · context carried over".
 * Everything above it reached the new provider as a handoff.
 */
export function ProviderSwitchDivider({ item }: { item: ProviderSwitchItem }) {
  const from = endpointLabel(item.fromProvider, useModelLabel(item.fromProvider, item.fromModel));
  const to = endpointLabel(item.toProvider, useModelLabel(item.toProvider, item.toModel));
  const carried = item.copiedHistory
    ? item.truncated ? "Forked with recent history" : "Forked with copied history"
    : handoffLabel(item.handoffKind, item.truncated);
  return (
    <div
      data-testid="provider-switch-divider"
      role="separator"
      aria-label={item.copiedHistory ? carried : `Switched from ${from} to ${to}, ${carried}`}
      className="flex w-full items-center gap-3 py-1 text-label text-subtle-foreground"
    >
      <span aria-hidden className="h-px min-w-6 flex-1 bg-line" />
      <span className="flex min-w-0 flex-wrap items-center justify-center gap-x-2 gap-y-1">
        {item.copiedHistory && from === to ? (
          <Split className="size-3 shrink-0 rotate-90" aria-hidden />
        ) : (
          <>
            <Endpoint provider={item.fromProvider} label={from} />
            <ArrowRight className="size-3 shrink-0" aria-hidden />
            <Endpoint provider={item.toProvider} label={to} current />
          </>
        )}
        <span className="shrink-0">{carried}</span>
      </span>
      <span aria-hidden className="h-px min-w-6 flex-1 bg-line" />
    </div>
  );
}
