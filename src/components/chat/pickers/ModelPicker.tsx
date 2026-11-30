import { useEffect, useRef, useState } from "react";
import { Check, ChevronDown, Zap } from "lucide-react";

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import { sessionProviderLabel } from "@/lib/agent-chat/session-mentions";
import type { AgentChatProviderKind } from "@/tauri/types";
import { ProviderLogo } from "../provider-logo";
import { focusCmdkOnOpen } from "./focus-cmdk-root";
import {
  CONTEXT_ROW_POPOVER,
  CONTEXT_ROW_TRIGGER,
  FOOTER_TRIGGER,
  FOOTER_TRIGGER_ICON_ONLY,
  leafModelName,
  PICKER_GROUP,
  type PickerPlacement,
} from "./footer-trigger";
import {
  ReasoningStrip,
  reasoningDescription,
  reasoningTriggerSuffix,
  resolveReasoning,
  type ReasoningControls,
} from "./reasoning-strip";
import { refreshProviderCapabilitiesForIntent } from "@/stores/provider-capabilities-store";

// The model list + default-model / label helpers moved to
// `@/lib/agent-chat/capability-defaults` in the Stage C Effort-lock
// fix. This file used to carry a hand-maintained `CLAUDE_MODELS` /
// `CODEX_MODELS` table that diverged from Rust's
// `provider-capabilities-store` truth (3 vs 5 Claude models). Re-
// export the capability-driven helpers here so existing callers
// (AgentChatPane, chat-draft-store, etc.) don't need an import path
// change.
import {
  capabilityDefaults,
  defaultModelId,
  modelsForProvider as modelsForProviderFromCaps,
  modelLabel as modelLabelFromCaps,
} from "@/lib/agent-chat/capability-defaults";

export const defaultModelForProvider = defaultModelId;

export function modelsForProvider(
  provider: AgentChatProviderKind,
): Array<{ id: string; label: string; description: string | null }> {
  return modelsForProviderFromCaps(provider);
}

export function modelLabel(
  provider: AgentChatProviderKind,
  id: string | null,
): string {
  if (!id) {
    const fallback = modelsForProviderFromCaps(provider)[0]?.label;
    return fallback ?? "Model";
  }
  return modelLabelFromCaps(provider, id);
}

// Re-exported for call sites that want the full seed (model + effort
// + contextWindow + permissionMode). Kept here so imports can come
// from a single picker module.
export { capabilityDefaults };

interface Props {
  provider: AgentChatProviderKind;
  value: string | null;
  onChange: (model: string) => void;
  disabled?: boolean;
  /** Imperative open request — increments each time the composer's
   *  `/model` slash command fires. `0` / `undefined` means "no
   *  request yet"; any increment pops the picker open. */
  openSignal?: number;
  /** Narrow composer: show only the model's leaf name. */
  leafLabel?: boolean;
  /** Tight composer: only the provider mark; the model name moves to the
   *  tooltip and accessible name. */
  iconOnly?: boolean;
  /** Footer row (default) or the context row under the composer. */
  placement?: PickerPlacement;
  /** The current model's effort, speed and context choices, set in a strip
   *  under the list and named beside the model on the trigger. */
  reasoning?: ReasoningControls;
}

export function ModelPicker({
  provider,
  value,
  onChange,
  disabled,
  openSignal,
  leafLabel = false,
  iconOnly = false,
  placement = "footer",
  reasoning,
}: Props) {
  const [open, setOpen] = useState(false);
  const inContextRow = placement === "context-row";
  const list = modelsForProvider(provider);
  const current = value ?? list[0]?.id ?? "";

  // Consume the open signal exactly once per increment. Tracking the
  // last-seen value in a ref (instead of gating on `openSignal &&
  // !disabled`) prevents the picker from spontaneously reopening every
  // time `disabled` flips back to false — e.g. on session start/restart
  // — after `/model` has been used once in the pane's lifetime.
  const lastSignal = useRef(openSignal);
  useEffect(() => {
    if (openSignal !== lastSignal.current) {
      lastSignal.current = openSignal;
      if (!disabled) setOpen(true);
    }
  }, [openSignal, disabled]);

  useEffect(() => {
    if (!open) return;
    void refreshProviderCapabilitiesForIntent(provider);
  }, [open, provider]);

  const label = modelLabel(provider, current);
  const resolved = reasoning
    ? resolveReasoning(
        reasoning.model,
        reasoning.effortValue,
        reasoning.contextWindowValue,
        reasoning.labelMap,
        reasoning.serviceTier,
      )
    : null;
  const suffix = reasoning && !reasoning.hideInTrigger ? reasoningTriggerSuffix(resolved) : null;
  const summary = reasoningDescription(resolved);
  const title = summary ? `${label} · ${summary}` : label;

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          className={
            inContextRow
              ? cn(CONTEXT_ROW_TRIGGER, "shrink")
              : cn(
                  FOOTER_TRIGGER,
                  iconOnly ? FOOTER_TRIGGER_ICON_ONLY : "min-w-15 shrink",
                )
          }
          aria-label={iconOnly ? `Model: ${title}` : undefined}
          title={title}
        >
          <ProviderLogo provider={provider} className="size-3.5 shrink-0" />
          {!iconOnly && (
            <>
              <span className="max-w-35 truncate">
                {leafLabel
                  ? leafModelName(label, sessionProviderLabel(provider))
                  : label}
                {suffix && (
                  <span data-testid="model-picker-reasoning-label">
                    {" · "}
                    {suffix}
                  </span>
                )}
              </span>
              {resolved?.accelerated && (
                <Zap aria-hidden data-testid="fast-mode-indicator" className="size-3 fill-current" />
              )}
              {!inContextRow && (
                <ChevronDown className="size-3 shrink-0 text-subtle-foreground" />
              )}
            </>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        // In a short window the popup scrolls, so the strip under the list
        // is never cut off.
        className="thin-scrollbar flex max-h-(--radix-popover-content-available-height) w-90 max-w-[calc(100vw-2rem)] flex-col overflow-x-hidden overflow-y-auto p-0"
        aria-label="Choose model"
        {...(inContextRow ? CONTEXT_ROW_POPOVER : { align: "start" as const })}
        onOpenAutoFocus={focusCmdkOnOpen}
      >
        <Command className="bg-transparent">
          <CommandList className="max-h-75 thin-scrollbar">
            <CommandEmpty>No models available</CommandEmpty>
            <CommandGroup heading={sessionProviderLabel(provider)} className={PICKER_GROUP}>
              {list.map((model) => (
                <CommandItem
                  key={model.id}
                  value={model.id}
                  onSelect={() => {
                    onChange(model.id);
                    setOpen(false);
                  }}
                  className="h-7.5 min-h-7.5 gap-2.5 py-0"
                  showCheckmark={false}
                >
                  <span
                    className={cn(
                      "max-w-[60%] shrink-0 truncate text-foreground",
                      current === model.id && "font-semibold",
                    )}
                  >
                    {model.label}
                  </span>
                  <span
                    className="min-w-0 flex-1 truncate text-label text-subtle-foreground"
                    title={model.description ?? undefined}
                  >
                    {model.description}
                  </span>
                  <Check
                    className={cn(
                      "size-3.5 shrink-0 text-foreground",
                      current === model.id ? "opacity-100" : "opacity-0",
                    )}
                  />
                </CommandItem>
              ))}
            </CommandGroup>
          </CommandList>
        </Command>
        {reasoning && <ReasoningStrip controls={reasoning} disabled={disabled} />}
      </PopoverContent>
    </Popover>
  );
}
