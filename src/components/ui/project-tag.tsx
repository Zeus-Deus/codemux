import { cn } from "@/lib/utils";

export function projectInitials(name: string): string {
  const words = name
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .split(/[^\p{L}\p{N}]+/u)
    .filter(Boolean);
  if (words.length === 0) return "?";
  if (words.length > 1) return (words[0]![0]! + words[1]![0]!).toUpperCase();
  const word = words[0]!;
  const rest = word.slice(1);
  const consonant = rest.match(/[^aeiouy\d]/i)?.[0] ?? rest[0] ?? "";
  return (word[0]! + consonant).toUpperCase();
}

const HEX_COLOR = /^#[0-9a-f]{6}$/i;

interface ProjectTagProps {
  name: string;
  color?: string | null;
  className?: string;
}

export function ProjectTag({ name, color, className }: ProjectTagProps) {
  const tinted = !!color && HEX_COLOR.test(color);
  return (
    <span
      role="img"
      aria-label={name}
      title={name}
      data-slot="project-tag"
      className={cn(
        "inline-flex h-4 shrink-0 items-center rounded-[calc(var(--radius-sm)-2px)] px-1 font-mono text-micro leading-none font-semibold select-none",
        !tinted && "bg-surface-3 text-muted-foreground",
        className,
      )}
      style={
        tinted
          ? {
              backgroundColor: `color-mix(in srgb, ${color} 20%, transparent)`,
              color: `color-mix(in oklab, ${color} 60%, var(--foreground))`,
            }
          : undefined
      }
    >
      {projectInitials(name)}
    </span>
  );
}
