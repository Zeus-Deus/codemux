import { serviceTierOptions, resolveServiceTier } from "@/lib/agent-chat/model-resolution";
import { useState } from "react";
import { Brain, Check, ChevronDown, Zap } from "lucide-react";

import {
  Command,
  CommandEmpty,
  CommandGroup,
  CommandItem,
  CommandList,
  CommandSeparator,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { cn } from "@/lib/utils";
import type { ChatModelInfo } from "@/tauri/types";
import { focusCmdkOnOpen } from "./focus-cmdk-root";
import {
  CONTEXT_ROW_HIDE_EFFORT,
  CONTEXT_ROW_HIDE_SECONDARY,
  CONTEXT_ROW_POPOVER,
  CONTEXT_ROW_TRIGGER,
  FOOTER_SEPARATOR,
  FOOTER_TRIGGER,
  FOOTER_TRIGGER_ICON_ONLY,
  PICKER_COLLISION_PADDING,
  PICKER_COMMAND,
  PICKER_CONTENT,
  PICKER_GROUP,
  PICKER_LIST,
  PICKER_ROW,
  PICKER_ROW_CHECK,
  PICKER_ROW_DESCRIPTION,
  PICKER_ROW_TITLE,
  PICKER_SEPARATOR,
  type PickerPlacement,
} from "./footer-trigger";
import { effortDescription, effortLabel } from "./reasoning-strip";

interface Props {
  model: ChatModelInfo | null;
  effortValue: string | null;
  contextWindowValue: string | null;
  labelMap: Record<string, string>;
  ultrathinkInBodyText: boolean;
  serviceTier: string;
  onEffortChange: (nextValue: string) => void;
  onContextWindowChange: (nextValue: string) => void;
  onServiceTierChange: (serviceTier: string) => void;
  disabled?: boolean;
  withSeparator?: boolean;
  iconOnly?: boolean;
  placement?: PickerPlacement;
}

export function ReasoningPicker({
  model,
  effortValue,
  contextWindowValue,
  labelMap,
  ultrathinkInBodyText,
  serviceTier,
  onEffortChange,
  onContextWindowChange,
  onServiceTierChange,
  disabled,
  withSeparator,
  iconOnly = false,
  placement = "footer",
}: Props) {
  const inContextRow = placement === "context-row";
  const [open, setOpen] = useState(false);

  if (!model) return null;

  const effortLevels = [
    ...model.effort_levels,
    ...model.prompt_injected_effort_levels,
  ];
  const contextOptions = model.context_window_options;
  const hasEffortSection = effortLevels.length > 0;
  const hasContextSection = contextOptions.length > 1;
  const tiers = serviceTierOptions(model);
  const hasServiceTierSection = tiers.length > 1;
  const currentTier = resolveServiceTier(model, serviceTier);
  const tierLabel = tiers.find((tier) => tier.value === currentTier)?.label ?? "Standard";
  const accelerated = ["fast", "priority", "ultrafast"].includes(currentTier);

  if (!hasEffortSection && !hasContextSection && !hasServiceTierSection) {
    return null;
  }

  const currentEffort =
    effortValue && effortLevels.includes(effortValue)
      ? effortValue
      : (model.default_effort ?? effortLevels[0] ?? null);

  const defaultContextWindow =
    contextOptions.find((o) => o.is_default)?.value ??
    contextOptions[0]?.value ??
    null;
  const currentContextWindow =
    contextWindowValue &&
    contextOptions.some((o) => o.value === contextWindowValue)
      ? contextWindowValue
      : defaultContextWindow;

  const effortLabelText = currentEffort
    ? effortLabel(labelMap, currentEffort)
    : null;
  const contextLabelText = currentContextWindow
    ? (contextOptions.find((o) => o.value === currentContextWindow)?.label ??
      currentContextWindow)
    : null;

  const reasoningLabel = (() => {
    if (effortLabelText && contextLabelText) {
      return `${effortLabelText} · ${contextLabelText}`;
    }
    return effortLabelText ?? contextLabelText ?? null;
  })();
  const triggerLabel = reasoningLabel ?? tierLabel;
  const showIconOnly = iconOnly && (accelerated || !!reasoningLabel);
  const triggerAriaLabel = reasoningLabel
    ? `Reasoning: ${reasoningLabel}; service tier: ${tierLabel}`
    : `Service tier: ${tierLabel}`;

  const optionRow = (
    title: string,
    description: string,
    selected: boolean,
    isDefault: boolean,
  ) => (
    <>
      <div className="flex min-w-0 flex-1 flex-col gap-px">
        <span className={cn(PICKER_ROW_TITLE, "truncate")}>
          {title}
          {isDefault ? (
            <span className="ml-1.5 font-normal text-subtle-foreground">
              (default)
            </span>
          ) : null}
        </span>
        {description ? (
          <span className={PICKER_ROW_DESCRIPTION}>{description}</span>
        ) : null}
      </div>
      <Check
        className={cn(
          PICKER_ROW_CHECK,
          selected ? "opacity-100" : "opacity-0",
        )}
      />
    </>
  );

  return (
    <>
      {withSeparator && <span aria-hidden className={FOOTER_SEPARATOR} />}
      <Popover open={open} onOpenChange={setOpen}>
        <PopoverTrigger asChild>
          <button
            type="button"
            disabled={disabled}
            aria-label={triggerAriaLabel}
            title={triggerAriaLabel}
            className={
              inContextRow
                ? CONTEXT_ROW_TRIGGER
                : cn(FOOTER_TRIGGER, showIconOnly && FOOTER_TRIGGER_ICON_ONLY)
            }
          >
            {accelerated ? (
              <Zap
                aria-hidden
                data-testid="fast-mode-indicator"
                className="size-3.5 fill-current text-foreground"
              />
            ) : reasoningLabel ? (
              <Brain className="size-3.5" />
            ) : null}
            {inContextRow ? (
              <span
                className={cn(
                  "max-w-50 truncate",
                  (accelerated || reasoningLabel) && CONTEXT_ROW_HIDE_EFFORT,
                )}
              >
                {effortLabelText && contextLabelText ? (
                  <>
                    {effortLabelText}
                    <span className={CONTEXT_ROW_HIDE_SECONDARY}>
                      {" · "}
                      {contextLabelText}
                    </span>
                  </>
                ) : (
                  triggerLabel
                )}
              </span>
            ) : (
              !showIconOnly && (
                <>
                  <span className="max-w-50 truncate">{triggerLabel}</span>
                  <ChevronDown className="size-3 text-subtle-foreground" />
                </>
              )
            )}
          </button>
        </PopoverTrigger>
        <PopoverContent
          className={PICKER_CONTENT}
          aria-label="Reasoning options"
          {...(inContextRow ? CONTEXT_ROW_POPOVER : { align: "start" as const })}
          collisionPadding={PICKER_COLLISION_PADDING}
          onOpenAutoFocus={focusCmdkOnOpen}
        >
          <Command
            label="Reasoning options"
            className={PICKER_COMMAND}
            defaultValue={
              hasEffortSection && currentEffort
                ? `effort:${currentEffort}`
                : hasContextSection && currentContextWindow
                  ? `ctx:${currentContextWindow}`
                  : `service-tier:${currentTier}`
            }
          >
            {hasEffortSection && ultrathinkInBodyText ? (
              <div className="px-2 pt-1.5 pb-1 text-label text-subtle-foreground">
                Your prompt contains &quot;ultrathink&quot; in the text. Remove
                it to change effort.
              </div>
            ) : null}
            <CommandList className={PICKER_LIST}>
              <CommandEmpty>No reasoning options</CommandEmpty>

              {hasEffortSection && (
                <CommandGroup heading="Effort" className={PICKER_GROUP}>
                  {effortLevels.map((level) => (
                    <CommandItem
                      key={`effort-${level}`}
                      value={`effort:${level}`}
                      disabled={ultrathinkInBodyText}
                      onSelect={() => {
                        if (ultrathinkInBodyText) return;
                        onEffortChange(level);
                      }}
                      className={PICKER_ROW}
                      showCheckmark={false}
                    >
                      {optionRow(
                        effortLabel(labelMap, level),
                        effortDescription(model, level),
                        currentEffort === level,
                        level === model.default_effort,
                      )}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}

              {hasEffortSection &&
                (hasContextSection || hasServiceTierSection) && (
                  <CommandSeparator className={PICKER_SEPARATOR} />
                )}

              {hasContextSection && (
                <CommandGroup heading="Context window" className={PICKER_GROUP}>
                  {contextOptions.map((option) => (
                    <CommandItem
                      key={`ctx-${option.value}`}
                      value={`ctx:${option.value}`}
                      onSelect={() => onContextWindowChange(option.value)}
                      className={PICKER_ROW}
                      showCheckmark={false}
                    >
                      {optionRow(
                        option.label,
                        "",
                        currentContextWindow === option.value,
                        option.is_default,
                      )}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}

              {hasContextSection && hasServiceTierSection && (
                <CommandSeparator className={PICKER_SEPARATOR} />
              )}

              {hasServiceTierSection && (
                <CommandGroup heading="Service tier" className={PICKER_GROUP}>
                  {tiers.map((tier) => (
                    <CommandItem
                      key={tier.value}
                      value={`service-tier:${tier.value}`}
                      onSelect={() => onServiceTierChange(tier.value)}
                      className={PICKER_ROW}
                      showCheckmark={false}
                    >
                      {optionRow(
                        tier.label,
                        tier.description,
                        currentTier === tier.value,
                        tier.value === "default",
                      )}
                    </CommandItem>
                  ))}
                </CommandGroup>
              )}
            </CommandList>
          </Command>
        </PopoverContent>
      </Popover>
    </>
  );
}
