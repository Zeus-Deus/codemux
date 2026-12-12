import { Zap } from "lucide-react";

import { ToggleGroup, ToggleGroupItem } from "@/components/ui/toggle-group";
import { resolveServiceTier, serviceTierOptions } from "@/lib/agent-chat/model-resolution";
import type { ChatModelInfo } from "@/tauri/types";

/** What the model picker needs to show and change the current model's
 *  effort, speed and context size. */
export interface ReasoningControls {
  /** The model the chat runs, or null while capabilities load. */
  model: ChatModelInfo | null;
  effortValue: string | null;
  contextWindowValue: string | null;
  labelMap: Record<string, string>;
  /** The draft says "ultrathink" outside the prefix: effort is locked. */
  ultrathinkInBodyText: boolean;
  serviceTier: string;
  onEffortChange: (nextValue: string) => void;
  onContextWindowChange: (nextValue: string) => void;
  onServiceTierChange: (serviceTier: string) => void;
  /** Narrow toolbar: the trigger leaves the effort out of its label. */
  hideInTrigger?: boolean;
}

// Short description lines for each effort level, shown on hover. The
// provider's own catalog text wins when it ships one (Codex reports a blurb
// per effort level over `model/list`), so a level added upstream reads
// correctly without a frontend bump; this map covers providers that report
// nothing.
const DEFAULT_EFFORT_DESCRIPTIONS: Record<string, string> = {
  none: "No extra reasoning",
  minimal: "Fastest, minimal reasoning",
  low: "Light reasoning",
  medium: "Balanced default",
  high: "Thorough reasoning",
  xhigh: "Extra-thorough reasoning",
  max: "Deepest reasoning",
  ultra: "Deepest reasoning with automatic task delegation",
  ultracode:
    "Extra-thorough reasoning plus standing multi-agent workflow orchestration",
  ultrathink:
    'Prepends "Ultrathink:" to your prompt for extra-thorough reasoning',
};

export function effortDescription(model: ChatModelInfo, id: string): string {
  return model.effort_descriptions?.[id] ?? DEFAULT_EFFORT_DESCRIPTIONS[id] ?? "";
}

export function effortLabel(labelMap: Record<string, string>, id: string): string {
  return labelMap[id] ?? id;
}

const ACCELERATED_TIERS = ["fast", "priority", "ultrafast"];

export interface ResolvedReasoning {
  effortLevels: string[];
  currentEffort: string | null;
  contextOptions: ChatModelInfo["context_window_options"];
  currentContextWindow: string | null;
  defaultContextWindow: string | null;
  tiers: ReturnType<typeof serviceTierOptions>;
  currentTier: string;
  tierLabel: string;
  accelerated: boolean;
  hasEffort: boolean;
  hasContext: boolean;
  hasTiers: boolean;
  effortLabelText: string | null;
  contextLabelText: string | null;
}

/**
 * The model's runtime choices with the chat's saved values resolved against
 * them. A null or stale saved value falls back to the model's default, so
 * the trigger and the selected segment never disagree. `null` when the model
 * offers nothing to choose.
 */
export function resolveReasoning(
  model: ChatModelInfo | null,
  effortValue: string | null,
  contextWindowValue: string | null,
  labelMap: Record<string, string>,
  serviceTier: string,
): ResolvedReasoning | null {
  if (!model) return null;
  const effortLevels = [
    ...model.effort_levels,
    ...model.prompt_injected_effort_levels,
  ];
  const contextOptions = model.context_window_options;
  const tiers = serviceTierOptions(model);
  const hasEffort = effortLevels.length > 0;
  const hasContext = contextOptions.length > 1;
  const hasTiers = tiers.length > 1;
  if (!hasEffort && !hasContext && !hasTiers) return null;

  const currentEffort =
    effortValue && effortLevels.includes(effortValue)
      ? effortValue
      : (model.default_effort ?? effortLevels[0] ?? null);
  const defaultContextWindow =
    contextOptions.find((o) => o.is_default)?.value ??
    contextOptions[0]?.value ??
    null;
  const currentContextWindow =
    contextWindowValue && contextOptions.some((o) => o.value === contextWindowValue)
      ? contextWindowValue
      : defaultContextWindow;
  const currentTier = resolveServiceTier(model, serviceTier);
  return {
    effortLevels,
    currentEffort,
    contextOptions,
    currentContextWindow,
    defaultContextWindow,
    tiers,
    currentTier,
    tierLabel: tiers.find((tier) => tier.value === currentTier)?.label ?? "Standard",
    accelerated: ACCELERATED_TIERS.includes(currentTier),
    hasEffort,
    hasContext,
    hasTiers,
    effortLabelText: currentEffort ? effortLabel(labelMap, currentEffort) : null,
    contextLabelText: currentContextWindow
      ? (contextOptions.find((o) => o.value === currentContextWindow)?.label ??
        currentContextWindow)
      : null,
  };
}

/** The part of the model button's label that names the runtime choices:
 *  the effort, then the context size whenever the model offers a choice of
 *  one (on its default too, so the label never changes shape). */
export function reasoningTriggerSuffix(resolved: ResolvedReasoning | null): string | null {
  if (!resolved) return null;
  const parts = [
    resolved.hasEffort ? resolved.effortLabelText : null,
    resolved.hasContext ? resolved.contextLabelText : null,
  ].filter((part): part is string => !!part);
  return parts.length > 0 ? parts.join(" · ") : null;
}

/** Accessible description of every runtime choice, for the trigger. */
export function reasoningDescription(resolved: ResolvedReasoning | null): string | null {
  if (!resolved) return null;
  return [
    resolved.hasEffort && resolved.effortLabelText ? `effort ${resolved.effortLabelText}` : null,
    resolved.hasContext && resolved.contextLabelText ? `context ${resolved.contextLabelText}` : null,
    resolved.hasTiers ? `speed ${resolved.tierLabel}` : null,
  ]
    .filter(Boolean)
    .join(", ");
}

function withDefault(text: string, isDefault: boolean): string {
  return isDefault ? `${text} (default)` : text;
}

/** One labelled row of segmented choices. */
function StripRow({
  label,
  children,
}: {
  label: string;
  children: React.ReactNode;
}) {
  return (
    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1">
      <span className="w-13 shrink-0 text-label text-subtle-foreground">{label}</span>
      {children}
    </div>
  );
}

/**
 * The strip under the model list: the current model's effort, speed and
 * context choices as segmented rows. Each choice applies at once and the
 * picker stays open, so they can be set together.
 */
export function ReasoningStrip({
  controls,
  disabled = false,
  note,
}: {
  controls: ReasoningControls;
  disabled?: boolean;
  /** A quiet line at the strip's end (the provider-switch hint). */
  note?: React.ReactNode;
}) {
  const { model, labelMap, ultrathinkInBodyText } = controls;
  const resolved = resolveReasoning(
    model,
    controls.effortValue,
    controls.contextWindowValue,
    labelMap,
    controls.serviceTier,
  );
  if (!model || !resolved) {
    return note ? (
      <div
        data-testid="reasoning-strip"
        className="flex shrink-0 items-center bg-background px-3.5 py-2.5 text-label text-subtle-foreground border-t border-line"
      >
        {note}
      </div>
    ) : null;
  }
  return (
    <div
      data-testid="reasoning-strip"
      className="flex shrink-0 flex-col gap-1.5 bg-background px-3.5 pt-2.5 pb-3 border-t border-line"
    >
      {resolved.hasEffort && (
        <StripRow label="Effort">
          <ToggleGroup
            type="single"
            size="sm"
            spacing={0.5}
            aria-label="Effort"
            className="flex-wrap"
            value={resolved.currentEffort ?? ""}
            disabled={disabled || ultrathinkInBodyText}
            onValueChange={(value) => {
              if (value && !ultrathinkInBodyText) controls.onEffortChange(value);
            }}
          >
            {resolved.effortLevels.map((level) => {
              const description = effortDescription(model, level);
              return (
                <ToggleGroupItem
                  key={level}
                  value={level}
                  data-testid={`reasoning-effort-${level}`}
                  title={withDefault(
                    description || effortLabel(labelMap, level),
                    level === model.default_effort,
                  )}
                >
                  {effortLabel(labelMap, level)}
                </ToggleGroupItem>
              );
            })}
          </ToggleGroup>
        </StripRow>
      )}
      {resolved.hasEffort && ultrathinkInBodyText && (
        <p className="pl-15.5 text-label text-subtle-foreground">
          Your prompt contains &quot;ultrathink&quot; in the text. Remove it to change effort.
        </p>
      )}
      {resolved.hasTiers && (
        <StripRow label="Speed">
          <ToggleGroup
            type="single"
            size="sm"
            spacing={0.5}
            aria-label="Speed"
            className="flex-wrap"
            value={resolved.currentTier}
            disabled={disabled}
            onValueChange={(value) => {
              if (value) controls.onServiceTierChange(value);
            }}
          >
            {resolved.tiers.map((tier) => (
              <ToggleGroupItem
                key={tier.value}
                value={tier.value}
                data-testid={`reasoning-tier-${tier.value}`}
                title={withDefault(tier.description || tier.label, tier.value === "default")}
              >
                {ACCELERATED_TIERS.includes(tier.value) && <Zap aria-hidden />}
                {tier.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </StripRow>
      )}
      {resolved.hasContext && (
        <StripRow label="Context">
          <ToggleGroup
            type="single"
            size="sm"
            spacing={0.5}
            aria-label="Context window"
            className="flex-wrap"
            value={resolved.currentContextWindow ?? ""}
            disabled={disabled}
            onValueChange={(value) => {
              if (value) controls.onContextWindowChange(value);
            }}
          >
            {resolved.contextOptions.map((option) => (
              <ToggleGroupItem
                key={option.value}
                value={option.value}
                data-testid={`reasoning-context-${option.value}`}
                title={withDefault(`${option.label} context window`, option.is_default)}
              >
                {option.label}
              </ToggleGroupItem>
            ))}
          </ToggleGroup>
        </StripRow>
      )}
      {note && <p className="text-label text-subtle-foreground">{note}</p>}
    </div>
  );
}
