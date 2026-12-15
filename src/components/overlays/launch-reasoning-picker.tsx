import { useMemo, useState } from "react";
import { Brain, Check, ChevronDown } from "lucide-react";

import {
  Command,
  CommandGroup,
  CommandItem,
  CommandList,
} from "@/components/ui/command";
import {
  Popover,
  PopoverContent,
  PopoverTrigger,
} from "@/components/ui/popover";
import { focusCmdkOnOpen } from "@/components/chat/pickers/focus-cmdk-root";
import { cn } from "@/lib/utils";
import type { ReasoningOption } from "@/lib/launch-models";

interface Props {
  reasoningOptions: ReasoningOption[];
  selectedReasoning: string | null;
  defaultReasoning: string | null;
  onReasoningChange: (reasoning: string) => void;
  contextOptions: ReasoningOption[];
  selectedContext: string | null;
  defaultContext: string | null;
  onContextChange: (context: string) => void;
  disabled?: boolean;
  triggerClassName?: string;
}

export function LaunchReasoningPicker({
  reasoningOptions,
  selectedReasoning,
  defaultReasoning,
  onReasoningChange,
  contextOptions,
  selectedContext,
  defaultContext,
  onContextChange,
  disabled,
  triggerClassName,
}: Props) {
  const [open, setOpen] = useState(false);

  const hasEffort = reasoningOptions.length > 0;
  const hasContext = contextOptions.length > 0;

  const currentReasoning =
    (selectedReasoning &&
      reasoningOptions.some((o) => o.value === selectedReasoning) &&
      selectedReasoning) ||
    defaultReasoning ||
    null;
  const currentContext =
    (selectedContext &&
      contextOptions.some((o) => o.value === selectedContext) &&
      selectedContext) ||
    defaultContext ||
    null;

  const pillLabel = useMemo(() => {
    const parts: string[] = [];
    const r = reasoningOptions.find((o) => o.value === currentReasoning);
    if (r) parts.push(r.label);
    const c = contextOptions.find((o) => o.value === currentContext);
    if (c) parts.push(c.label);
    return parts.join(" · ");
  }, [reasoningOptions, contextOptions, currentReasoning, currentContext]);

  if (!hasEffort && !hasContext) return null;

  const renderRow = (
    opt: ReasoningOption,
    current: string | null,
    onPick: (value: string) => void,
  ) => (
    <CommandItem
      key={opt.value}
      value={opt.value}
      onSelect={() => onPick(opt.value)}
      className="gap-2"
    >
      <span className={cn("min-w-0 flex-1 truncate text-foreground", current === opt.value && "font-semibold")}>
        {opt.label}
      </span>
      <Check
        className={cn(
          "size-3.5 text-foreground",
          current === opt.value ? "visible" : "invisible",
        )}
      />
    </CommandItem>
  );

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          aria-label="Select reasoning and context"
          disabled={disabled}
          className={cn(
            "inline-flex h-6.5 items-center gap-1.5 rounded-sm px-1.75 text-label text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground disabled:pointer-events-none disabled:text-subtle-foreground",
            triggerClassName,
          )}
        >
          <Brain className="size-3.5" />
          {pillLabel ? (
            <span className="max-w-[160px] truncate">{pillLabel}</span>
          ) : null}
          <ChevronDown className="ml-auto size-3 text-subtle-foreground" />
        </button>
      </PopoverTrigger>
      <PopoverContent
        className="w-[260px] p-0"
        align="start"
        onOpenAutoFocus={focusCmdkOnOpen}
      >
        <Command shouldFilter={false}>
          <CommandList
            className="max-h-[340px]"
            onWheel={(e) => e.stopPropagation()}
          >
            {hasEffort ? (
              <CommandGroup heading="Reasoning">
                {reasoningOptions.map((opt) =>
                  renderRow(opt, currentReasoning, onReasoningChange),
                )}
              </CommandGroup>
            ) : null}

            {hasContext ? (
              <CommandGroup heading="Context window">
                {contextOptions.map((opt) =>
                  renderRow(opt, currentContext, onContextChange),
                )}
              </CommandGroup>
            ) : null}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
