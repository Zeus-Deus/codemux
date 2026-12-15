import { cn } from "@/lib/utils";
import type { ThemeDefinition, ThemeScheme } from "@/lib/themes";

export function ThemeCoins({ theme, size }: { theme: ThemeDefinition; size: number }) {
  const disc = { width: size, height: size };
  return (
    <span className="flex flex-none items-center" aria-hidden="true">
      <span
        className="rounded-full border border-line-strong"
        style={{ ...disc, background: theme.roles.card }}
      />
      <span
        className="rounded-full border border-foreground/30"
        style={{ ...disc, background: theme.roles.brandAccent, marginLeft: -Math.round(size * 0.36) }}
      />
    </span>
  );
}

export function ThemeSchemeBadge({
  scheme,
  className,
}: {
  scheme: ThemeScheme;
  className?: string;
}) {
  return (
    <span
      className={cn(
        "flex-none text-caption font-normal text-subtle-foreground capitalize",
        className,
      )}
    >
      {scheme}
    </span>
  );
}

export function ThemeAnsiDots({ theme }: { theme: ThemeDefinition }) {
  return (
    <span className="flex flex-none gap-0.75" aria-hidden="true">
      {[theme.ansi.green, theme.ansi.yellow, theme.ansi.cyan, theme.ansi.magenta].map(
        (color, index) => (
          <span
            key={`${color}-${index}`}
            className="size-2.25 rounded-sm"
            style={{ background: color }}
          />
        ),
      )}
    </span>
  );
}
