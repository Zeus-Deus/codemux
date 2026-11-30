import * as React from "react";

import { cn } from "@/lib/utils";

/** One keycap style for every shortcut hint: quiet mono text at the caption
 *  size, no chip. A key is a reminder of a gesture, so it never competes
 *  with the label it sits beside. */
function Kbd({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd"
      className={cn(
        "pointer-events-none inline-flex h-5 w-fit shrink-0 items-center justify-center gap-1 rounded-sm font-mono text-caption font-normal text-subtle-foreground select-none [&_svg:not([class*='size-'])]:size-3",
        className,
      )}
      {...props}
    />
  );
}

function KbdGroup({ className, ...props }: React.ComponentProps<"kbd">) {
  return (
    <kbd
      data-slot="kbd-group"
      className={cn("inline-flex items-center", className)}
      {...props}
    />
  );
}

/** `Ctrl+Shift+P` → `["Ctrl", "Shift", "P"]`; a trailing `+` key survives
 *  (`Ctrl++` → `["Ctrl", "+"]`). */
export function splitKeyCombo(keys: string): string[] {
  if (keys.length <= 1 || !keys.includes("+")) return [keys];
  const plusKey = keys.endsWith("++");
  const parts = (plusKey ? keys.slice(0, -2) : keys).split("+").filter(Boolean);
  return plusKey ? [...parts, "+"] : parts;
}

/** Draws `Ctrl+Shift+P` as one element per key joined by a quiet `+`, so
 *  screen readers and copied text read "Ctrl+Shift+P". */
function KbdKeys({ keys, className }: { keys: string; className?: string }) {
  const parts = splitKeyCombo(keys);
  return (
    <KbdGroup className={className}>
      {parts.map((part, index) => (
        <span key={index} className="contents">
          {index > 0 ? <span className="font-mono text-caption text-subtle-foreground">+</span> : null}
          <Kbd>{part}</Kbd>
        </span>
      ))}
    </KbdGroup>
  );
}

export { Kbd, KbdGroup, KbdKeys };
