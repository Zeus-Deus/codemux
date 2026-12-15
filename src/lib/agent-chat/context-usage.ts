import type { ContextUsageSnapshot } from "@/tauri/events";
import type { AgentChatProviderKind, ChatModelInfo } from "@/tauri/types";

export function contextUsageForProvider(
  usage: ContextUsageSnapshot | null,
  provider: AgentChatProviderKind | null,
): ContextUsageSnapshot | null {
  if (!usage) return null;
  if (usage.provider == null) return provider === "antigravity" ? null : usage;
  return usage.provider === provider ? usage : null;
}

function finite(value: number | null | undefined): number | null {
  return typeof value === "number" && Number.isFinite(value) ? value : null;
}

function positive(value: number | null | undefined): number | null {
  const n = finite(value);
  return n !== null && n > 0 ? n : null;
}

function trimDecimal(text: string): string {
  return text.endsWith(".0") ? text.slice(0, -2) : text;
}

export function formatContextTokens(value: number | null): string {
  const n = finite(value);
  if (n === null || n <= 0) return "0";
  if (n < 1_000) return String(Math.round(n));
  if (n < 10_000) return `${trimDecimal((n / 1_000).toFixed(1))}k`;
  const thousands = Math.round(n / 1_000);
  if (thousands < 1_000) return `${thousands}k`;
  return `${trimDecimal((n / 1_000_000).toFixed(1))}m`;
}

export function formatContextPercentage(value: number | null): string | null {
  const n = finite(value);
  if (n === null) return null;
  if (n < 10) return `${trimDecimal(n.toFixed(1))}%`;
  return `${Math.round(n)}%`;
}

export function resolveContextWindowTokens(
  model: ChatModelInfo | null | undefined,
  selectedContextWindow: string | null | undefined,
): number | null {
  const options = model?.context_window_options ?? [];
  if (selectedContextWindow) {
    const selected = options.find((o) => o.value === selectedContextWindow);
    const tokens = positive(selected?.context_window_tokens);
    if (tokens !== null) return tokens;
  }
  const fallback = options.find((o) => o.is_default);
  const fallbackTokens = positive(fallback?.context_window_tokens);
  if (fallbackTokens !== null) return fallbackTokens;
  return positive(model?.max_context_tokens);
}

export interface ContextUsageDisplay {
  usedTokens: number;
  maxTokens: number | null;
  usedPercentage: number | null;
  totalProcessedTokens: number | null;
  compactsAutomatically: boolean;
}

export function deriveContextUsageDisplay(
  snapshot: ContextUsageSnapshot | null | undefined,
  seedMaxTokens?: number | null,
): ContextUsageDisplay {
  const usedRaw = finite(snapshot?.used_tokens);
  const usedTokens = usedRaw !== null && usedRaw > 0 ? usedRaw : 0;
  const maxTokens = positive(snapshot?.max_tokens) ?? positive(seedMaxTokens);
  const usedPercentage =
    snapshot && maxTokens !== null
      ? Math.min(100, Math.max(0, (usedTokens / maxTokens) * 100))
      : null;
  const totalRaw = finite(snapshot?.total_processed_tokens);
  const totalProcessedTokens =
    totalRaw !== null && totalRaw > usedTokens ? totalRaw : null;
  return {
    usedTokens,
    maxTokens,
    usedPercentage,
    totalProcessedTokens,
    compactsAutomatically: snapshot?.compacts_automatically === true,
  };
}
