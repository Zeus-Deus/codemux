import { AlertCircle, AlertTriangle } from "lucide-react";

import { cn } from "@/lib/utils";
import type { SkillCompatibility } from "@/tauri/commands";

interface Props {
  level: Exclude<SkillCompatibility, "compatible">;
}

interface BadgeConfig {
  icon: typeof AlertTriangle;
  className: string;
  label: string;
}

const CONFIG: Record<Props["level"], BadgeConfig> = {
  "soft-warn": {
    icon: AlertTriangle,
    // "May reference external tools" (run-of-the-mill bash blocks, CLI
    // mentions): a quiet note that does not grab the row's attention.
    className: "text-muted-foreground",
    label: "Tool refs",
  },
  "hard-warn": {
    icon: AlertCircle,
    // The failure ink → "may not work in current session" (allowed-
    // tools frontmatter, mcp__ refs, foreign provider paths). Treats
    // it like a real warning the user should consider before invoking.
    className: "text-bad",
    label: "May not work",
  },
};

/**
 * Compact compatibility chip rendered next to the skill name in the
 * Settings → Skills list and at the top of the View modal. The
 * `compatibility-signals` array on the skill explains the *why*; this
 * badge is the at-a-glance summary.
 */
export function CompatibilityBadge({ level }: Props) {
  const config = CONFIG[level];
  const Icon = config.icon;
  return (
    <span
      data-testid="compatibility-badge"
      data-level={level}
      className={cn(
        "inline-flex shrink-0 items-center gap-1 text-caption font-medium",
        config.className,
      )}
    >
      <Icon className="size-3" aria-hidden />
      {config.label}
    </span>
  );
}
