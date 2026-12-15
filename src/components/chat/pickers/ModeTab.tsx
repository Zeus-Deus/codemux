import { useEffect, useState } from "react";
import {
  Bug,
  ListTodo,
  MessageCircleQuestion,
  X,
  type LucideIcon,
} from "lucide-react";

import { askModeDescription, DEBUG_MODE_DESCRIPTION } from "@/lib/agent-chat/mode-compatibility";
import { cn } from "@/lib/utils";
import type { AgentChatProviderKind } from "@/tauri/types";
import { providerLabel } from "../provider-logo";

export type ActivePillMode = "plan" | "ask" | "debug";

interface ModeConfig {
  label: string;
  bg: string;
  text: string;
  border: string;
  icon: LucideIcon;
}

const MODE_TAB_LOOK = {
  bg: "bg-popover",
  text: "text-foreground",
  border: "border-line-strong",
} as const;

export const MODE_CONFIG: Record<ActivePillMode, ModeConfig> = {
  plan: { label: "Plan", ...MODE_TAB_LOOK, icon: ListTodo },
  ask: { label: "Ask", ...MODE_TAB_LOOK, icon: MessageCircleQuestion },
  debug: { label: "Debug", ...MODE_TAB_LOOK, icon: Bug },
};

const EXIT_BACKSTOP_MS = 250;

export function ModeTab({
  mode,
  provider,
  onRemove,
}: {
  mode: ActivePillMode | null;
  provider: AgentChatProviderKind;
  onRemove: () => void;
}) {
  const [shown, setShown] = useState(mode);
  if (mode !== null && mode !== shown) setShown(mode);
  const leaving = mode === null && shown !== null;
  useEffect(() => {
    if (!leaving) return;
    const timer = setTimeout(() => setShown(null), EXIT_BACKSTOP_MS);
    return () => clearTimeout(timer);
  }, [leaving]);
  if (shown === null) return null;

  const config = MODE_CONFIG[shown];
  const Icon = config.icon;
  const description = shown === "ask"
    ? askModeDescription(provider, providerLabel(provider))
    : shown === "debug" ? DEBUG_MODE_DESCRIPTION : undefined;
  return (
    <div
      data-testid="composer-mode-tab"
      data-leaving={leaving || undefined}
      aria-hidden={leaving || undefined}
      inert={leaving}
      className={cn(
        "relative z-[2] -mb-px flex items-end overflow-hidden pl-2.5 transition-[height] duration-150 ease-out motion-reduce:transition-none",
        leaving ? "h-0" : "h-6.5 starting:h-0",
      )}
    >
      <div
        role="status"
        aria-label={`${config.label} mode active`}
        aria-description={description}
        title={description}
        onAnimationEnd={() => {
          if (leaving) setShown(null);
        }}
        className={cn(
          "group/tab inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-t-md border border-b-0 px-2.5 text-label font-medium duration-150 ease-out",
          leaving
            ? "animate-out slide-out-to-bottom fill-mode-forwards"
            : "animate-in slide-in-from-bottom",
          "motion-reduce:animate-none",
          config.bg,
          config.text,
          config.border,
        )}
      >
        <button
          type="button"
          onClick={onRemove}
          aria-label={`Leave ${config.label} mode`}
          className={cn(
            "group/leave relative grid size-3 place-items-center rounded-sm",
            "in-[[data-mobile]]:min-h-0! in-[[data-mobile]]:min-w-0!",
            "after:absolute after:-inset-y-1.5 after:-left-2.5 after:-right-1",
          )}
        >
          <Icon
            aria-hidden
            className={cn(
              "col-start-1 row-start-1 size-3 text-muted-foreground transition-opacity duration-100",
              "group-hover/tab:opacity-0 group-focus-visible/leave:opacity-0",
              "pointer-coarse:opacity-0 [@media(hover:none)]:opacity-0",
            )}
          />
          <X
            aria-hidden
            className={cn(
              "col-start-1 row-start-1 size-3 opacity-0 transition-opacity duration-100",
              "group-hover/tab:opacity-100 group-focus-visible/leave:opacity-100",
              "pointer-coarse:opacity-100 [@media(hover:none)]:opacity-100",
            )}
          />
        </button>
        <span>{config.label}</span>
      </div>
    </div>
  );
}
