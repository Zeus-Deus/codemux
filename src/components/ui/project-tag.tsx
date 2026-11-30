import { cn } from "@/lib/utils";

/**
 * Two letters that name a project: the first letters of its first two words
 * (`ledger-api` → LA), or for a one-word name its first letter and the first
 * consonant after it (`vexis` → VX).
 */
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
  /** The project's display name; read in full by assistive tech. */
  name: string;
  /** The project's colour (`#rrggbb`), as `ProjectAvatar` takes it. Without
   *  one the tag is a neutral chip: an uncoloured project should not look
   *  coloured. Its fill is an ink alpha, so it stays a step off whatever row
   *  fill (hover, selection, menu highlight) it sits on. */
  color?: string | null;
  className?: string;
}

/**
 * A small project tag: two mono initials on a soft tint of the project
 * colour, for rows that name their project without spending width on it.
 * The ink is the colour mixed toward the theme's ink, so it reads on light
 * and dark palettes alike.
 */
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
