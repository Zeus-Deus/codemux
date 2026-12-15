import { useState } from "react";
import { Check, ChevronDown, CornerDownRight, ListEnd, Shuffle, Square } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandGroup, CommandItem, CommandList } from "@/components/ui/command";
import {
  MESSAGE_DELIVERY_OPTIONS,
  STEERING_UNAVAILABLE,
  type MessageDelivery,
} from "@/lib/agent-chat/message-delivery";
import { cn } from "@/lib/utils";
import { focusCmdkOnOpen } from "./pickers/focus-cmdk-root";
import {
  FOOTER_TRIGGER,
  FOOTER_TRIGGER_ICON_ONLY,
  PICKER_GROUP,
  PICKER_ROW,
  PICKER_ROW_CHECK,
  PICKER_ROW_DESCRIPTION,
  PICKER_ROW_TITLE,
} from "./pickers/footer-trigger";

const deliveryIcons = { auto: Shuffle, queue: ListEnd, steer: CornerDownRight, interrupt: Square };

export function MessageDeliveryPicker({
  value,
  supportsSteering,
  disabled,
  onChange,
  iconOnly = false,
}: {
  value: MessageDelivery;
  supportsSteering: boolean;
  disabled?: boolean;
  onChange: (value: MessageDelivery) => void;
  /** Narrow composer: keep only the delivery icon (label stays the
   *  accessible name). */
  iconOnly?: boolean;
}) {
  const [open, setOpen] = useState(false);
  const selected = MESSAGE_DELIVERY_OPTIONS.find((option) => option.value === value)!;
  const Icon = deliveryIcons[value];
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <button
          type="button"
          disabled={disabled}
          aria-label={`Message delivery: ${selected.label}`}
          title={selected.description}
          className={cn(FOOTER_TRIGGER, iconOnly && FOOTER_TRIGGER_ICON_ONLY)}
        >
          {iconOnly ? (
            <Icon className="size-3.5" aria-hidden />
          ) : (
            <>
              <span>{value === "interrupt" ? "Interrupt" : selected.label}</span>
              <ChevronDown className="size-3 text-subtle-foreground" aria-hidden />
            </>
          )}
        </button>
      </PopoverTrigger>
      <PopoverContent
        align="end"
        side="top"
        className="w-80 max-w-[calc(100vw-24px)] p-0"
        aria-label="Message delivery"
        onOpenAutoFocus={focusCmdkOnOpen}
      >
        <Command label="Message delivery">
          <CommandList>
            <CommandGroup heading="Send while the agent is working" className={PICKER_GROUP}>
              {MESSAGE_DELIVERY_OPTIONS.map((option) => {
                const unavailable = option.value === "steer" && !supportsSteering;
                const OptionIcon = deliveryIcons[option.value];
                return (
                  <CommandItem
                    key={option.value}
                    value={option.value}
                    disabled={unavailable}
                    onSelect={() => {
                      onChange(option.value);
                      setOpen(false);
                    }}
                    className={PICKER_ROW}
                    showCheckmark={false}
                  >
                    <OptionIcon className="mt-0.75 size-3.5 shrink-0" aria-hidden />
                    <span className="flex min-w-0 flex-1 flex-col gap-px">
                      <span className="flex items-baseline justify-between gap-2">
                        <span className={cn(PICKER_ROW_TITLE, value === option.value && "font-semibold")}>{option.label}</span>
                        <span className="font-mono text-caption text-subtle-foreground">
                          {option.value === "auto" ? "Default" : `/${option.value}`}
                        </span>
                      </span>
                      <span className={PICKER_ROW_DESCRIPTION}>
                        {unavailable ? STEERING_UNAVAILABLE : option.description}
                      </span>
                    </span>
                    <Check
                      className={cn(PICKER_ROW_CHECK, value === option.value ? "opacity-100" : "opacity-0")}
                      aria-hidden
                    />
                  </CommandItem>
                );
              })}
            </CommandGroup>
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}
