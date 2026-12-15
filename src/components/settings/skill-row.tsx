import type { ReactNode } from "react";

import { BookOpen, ExternalLink, Eye, Link2 } from "lucide-react";

import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { cn } from "@/lib/utils";
import type { Skill } from "@/tauri/commands";

import { CompatibilityBadge } from "./compatibility-badge";

interface Props {
  skill: Skill;
  /** Whether this skill is enabled (visible in slash popup +
   *  injected on send). Disabled skills stay rendered here so the
   *  user can flip them back on. */
  enabled: boolean;
  /** Toggle the enabled / disabled state. */
  onToggleEnabled: () => void;
  /** Omitted when the row stands for several differing versions; each
   *  version then carries its own View / Open actions. */
  onView?: () => void;
  onOpenFile?: () => void;
  /** Where this skill was found, e.g. ["Claude", "Codex"]. */
  sources?: string[];
  /** Extra control shown before the switch (the versions toggle). */
  trailing?: ReactNode;
}

/**
 * One row in the Settings → Skills list. Mirrors the row layout from
 * `permissions-section.tsx`: leading icon, name + description, hover-
 * reveal action buttons. Compatibility badges sit inline with the name
 * so users see at-a-glance which skills carry warnings without opening
 * the modal.
 */
export function SkillRow({
  skill,
  enabled,
  onToggleEnabled,
  onView,
  onOpenFile,
  sources = [],
  trailing,
}: Props) {
  const status = skill.validationError
    ? `Invalid: ${skill.validationError}`
    : (skill.projections ?? [])
        .filter((projection) => projection.availability !== "unavailable")
        .map((projection) => {
          const provider =
            projection.targetProvider === "opencode"
              ? "OpenCode"
              : projection.targetProvider[0].toUpperCase() +
                projection.targetProvider.slice(1);
          if (projection.availability === "native") {
            return `Auto in ${provider}`;
          }
          if (projection.availability === "native-only") {
            return `Native only in ${provider}`;
          }
          return `Manual in ${provider}`;
        })
        .join(" · ");
  const canToggle = !skill.validationError;
  return (
    <div
      data-skill-row
      data-testid={`skill-row-${skill.id}`}
      data-enabled={enabled}
      className={cn(
        "group flex min-h-12 items-center gap-3 rounded-control px-2 py-1.5 transition-colors duration-100",
        "hover:bg-sel",
        // Disabled skills render in the quiet ink so users can see
        // they're still discovered but won't fire — the per-row
        // switch is the affordance to bring them back.
        !enabled && "text-subtle-foreground",
      )}
    >
      <BookOpen
        className={cn("size-3.5 shrink-0", enabled ? "text-muted-foreground" : "text-subtle-foreground")}
        aria-hidden
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span
            className={cn(
              "truncate text-body-sm font-medium",
              enabled ? "text-foreground" : "text-subtle-foreground line-through decoration-line-strong",
            )}
          >
            {skill.name}
          </span>
          {!enabled && (
            <span
              data-testid="skill-row-disabled-badge"
              className="shrink-0 text-caption text-subtle-foreground"
            >
              Disabled
            </span>
          )}
          {skill.compatibility !== "compatible" && (
            <CompatibilityBadge level={skill.compatibility} />
          )}
          {skill.symlinked && (
            <Tooltip>
              <TooltipTrigger asChild>
                <span
                  data-testid="skill-row-symlink-icon"
                  className="inline-flex items-center text-subtle-foreground hover:text-muted-foreground"
                  aria-label="Symlinked skill"
                >
                  <Link2 className="size-3" aria-hidden />
                </span>
              </TooltipTrigger>
              <TooltipContent side="top">
                Resolved from{" "}
                <span className="font-mono text-caption">{skill.filePath}</span>
              </TooltipContent>
            </Tooltip>
          )}
        </div>
        {skill.description && (
          <p className={cn("mt-0.5 truncate text-label", enabled ? "text-muted-foreground" : "text-subtle-foreground")}>
            {skill.description}
          </p>
        )}
        <p className="mt-0.5 truncate text-label text-subtle-foreground">
          {status || "Unavailable"}
        </p>
      </div>
      <div className="flex shrink-0 items-center gap-2">
        {sources.length > 0 && (
          <SourceTags sources={sources} />
        )}
        <div
          className={cn(
            "flex items-center gap-1",
            "opacity-0 transition-opacity duration-150",
            "group-hover:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100",
          )}
        >
          {skill.readable !== false && onView && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onView}
            >
              <Eye className="size-3.5" aria-hidden />
              View
            </Button>
          )}
          {skill.readable !== false && Boolean(skill.skillDir) && onOpenFile && (
            <Button
              variant="ghost"
              size="sm"
              onClick={onOpenFile}
              aria-label={`Open ${skill.name} in editor`}
            >
              <ExternalLink className="size-3.5" aria-hidden />
            </Button>
          )}
        </div>
        {trailing}
        {/* Switch sits outside the hover-reveal cluster — always
            visible so users know per-row enable/disable exists at
            a glance. Stops propagation so accidental clicks on the
            row don't fall through to the View action. */}
        <Switch
          checked={canToggle && enabled}
          onCheckedChange={onToggleEnabled}
          disabled={!canToggle}
          aria-label={
            !canToggle
              ? `${skill.name} is unavailable in Codemux`
              : enabled
              ? `Remove ${skill.name} from Codemux`
              : `Make ${skill.name} available in Codemux`
          }
          data-testid={`skill-row-switch-${skill.id}`}
        />
      </div>
    </div>
  );
}

/** Quiet labels naming each source of a skill. */
export function SourceTags({ sources }: { sources: string[] }) {
  return (
    <span className="flex items-center gap-2.5" data-testid="skill-source-tags">
      {sources.map((source) => (
        <span
          key={source}
          className="whitespace-nowrap text-caption text-subtle-foreground"
        >
          {source}
        </span>
      ))}
    </span>
  );
}
