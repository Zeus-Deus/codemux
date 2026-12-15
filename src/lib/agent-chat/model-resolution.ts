import type { ChatModelInfo, ServiceTierOption } from "@/tauri/types";

/**
 * Resolvers that mirror a reference multi-provider client's
 * `shared/src/model.ts` — keep a raw effort / context-window value
 * only when the active model supports it,
 * otherwise fall back to the model default.
 *
 * These are the primitives that enforce the compatibility rule: the UI
 * must never let a user keep an option the active model doesn't
 * support.
 */

export function hasEffortLevel(
  model: ChatModelInfo | null | undefined,
  value: string,
): boolean {
  return !!model?.effort_levels.includes(value);
}

export function isPromptInjectedEffort(
  model: ChatModelInfo | null | undefined,
  value: string,
): boolean {
  return !!model?.prompt_injected_effort_levels.includes(value);
}

export function resolveEffort(
  model: ChatModelInfo | null | undefined,
  raw: string | null | undefined,
): string | null {
  if (!model) return null;
  const trimmed = typeof raw === "string" ? raw.trim() : "";
  if (trimmed) {
    if (model.effort_levels.includes(trimmed)) return trimmed;
    if (model.prompt_injected_effort_levels.includes(trimmed)) return trimmed;
  }
  return model.default_effort ?? null;
}

export function effortForApi(
  model: ChatModelInfo | null | undefined,
  effort: string | null | undefined,
): string | null {
  if (!model || !effort) return null;
  if (model.prompt_injected_effort_levels.includes(effort)) {
    return model.default_effort ?? null;
  }
  return effort;
}

export function hasContextWindowOption(
  model: ChatModelInfo | null | undefined,
  value: string,
): boolean {
  return !!model?.context_window_options.some((o) => o.value === value);
}

export function getDefaultContextWindow(
  model: ChatModelInfo | null | undefined,
): string | null {
  return model?.context_window_options.find((o) => o.is_default)?.value ?? null;
}

export function resolveContextWindow(
  model: ChatModelInfo | null | undefined,
  raw: string | null | undefined,
): string | null {
  if (!model) return null;
  const dflt = getDefaultContextWindow(model);
  if (!raw) return dflt;
  return hasContextWindowOption(model, raw) ? raw : dflt;
}

/**
 * Apply the reference impl's `resolveClaudeApiModelId` trick
 * client-side: when the user picked `"1m"`, Anthropic expects the
 * model id to carry the
 * `[1m]` bracket suffix. Used by the frontend when constructing
 * `StartSessionInput` payloads for Claude — the Rust adapter also
 * applies the same mutation as a defense in depth.
 *
 * Ids that already carry a bracket suffix pass through unchanged: the
 * deployed CLI reports some models with the window pinned into the id
 * itself (e.g. `claude-fable-5[1m]`), and appending again would
 * produce an invalid `…[1m][1m]` id.
 */
export function resolveClaudeApiModelId(
  modelId: string,
  contextWindow: string | null | undefined,
): string {
  const alreadyPinned = /\[[^\]]*\]$/.test(modelId);
  if (contextWindow === "1m" && !alreadyPinned) return `${modelId}[1m]`;
  return modelId;
}

export function serviceTierOptions(
  model: ChatModelInfo | null | undefined,
): ServiceTierOption[] {
  const tiers = model?.service_tiers?.length
    ? model.service_tiers
    : model?.supports_fast_mode
      ? [{ value: "fast", label: "Fast", description: "Faster output at a premium usage rate" }]
      : [];
  return [
    { value: "default", label: "Standard", description: "Normal speed and usage rate" },
    ...tiers.filter((tier) => tier.value !== "default"),
  ];
}

export function resolveServiceTier(
  model: ChatModelInfo | null | undefined,
  raw: string | null | undefined,
): string {
  const tiers = serviceTierOptions(model);
  if (raw && tiers.some((tier) => tier.value === raw)) return raw;
  if (raw === "fast" && tiers.some((tier) => tier.value === "priority")) return "priority";
  return "default";
}
