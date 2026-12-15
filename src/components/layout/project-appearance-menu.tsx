import { Image as ImageIcon } from "lucide-react";
import {
  ContextMenuItem,
  ContextMenuLabel,
  ContextMenuSub,
  ContextMenuSubContent,
  ContextMenuSubTrigger,
} from "@/components/ui/context-menu";
import {
  MENU_ROW,
  MENU_SECTION_LABEL,
} from "@/components/ui/menu-chrome";
import { cn } from "@/lib/utils";
import { useProjectAppearance } from "./use-project-appearance";
import { useProjectAppearanceStore } from "@/stores/project-appearance-store";

/** The fixed accent palette offered for project avatars. Values are literal
 *  hex rather than theme tokens on purpose: this is user-chosen project
 *  identity (like a folder color), not themed UI chrome, so it must stay
 *  stable across light/dark and every theme variant. */
export const PROJECT_COLORS = [
  { name: "Red", value: "#ef4444" },
  { name: "Orange", value: "#f97316" },
  { name: "Yellow", value: "#eab308" },
  { name: "Lime", value: "#84cc16" },
  { name: "Green", value: "#22c55e" },
  { name: "Teal", value: "#14b8a6" },
  { name: "Cyan", value: "#06b6d4" },
  { name: "Blue", value: "#3b82f6" },
  { name: "Indigo", value: "#6366f1" },
  { name: "Purple", value: "#a855f7" },
  { name: "Pink", value: "#ec4899" },
  { name: "Slate", value: "#64748b" },
];

interface Props {
  projectName: string;
  projectPath: string;
  onRequestImageDialog: () => void;
}

export function ProjectAppearanceMenu({
  projectName,
  projectPath,
  onRequestImageDialog,
}: Props) {
  const { customColor, imageUrl } = useProjectAppearance(projectPath);
  const setColor = useProjectAppearanceStore((s) => s.setColor);

  const selected =
    PROJECT_COLORS.find((c) => c.value === customColor) ?? null;

  return (
    <ContextMenuSub>
      <ContextMenuSubTrigger
        aria-label={`Project ${projectName}`}
        className={MENU_ROW}
      >
        <ImageIcon />
        <span className="min-w-0 flex-1 truncate">
          Project &ldquo;{projectName}&rdquo;
        </span>
        <span
          aria-hidden
          className={cn(
            "size-[9px] shrink-0 rounded-sm",
            !selected && "bg-foreground/20",
          )}
          style={selected ? { backgroundColor: selected.value } : undefined}
        />
      </ContextMenuSubTrigger>
      <ContextMenuSubContent sideOffset={-4} alignOffset={-6} className="w-[274px]">
        <ContextMenuItem className={MENU_ROW} onClick={onRequestImageDialog}>
          <ImageIcon />
          <span className="flex-1">
            {imageUrl ? "Change image…" : "Set image…"}
          </span>
        </ContextMenuItem>

        <ContextMenuLabel className={cn(MENU_SECTION_LABEL, "mt-1")}>Color</ContextMenuLabel>
        <div className="grid grid-cols-7 gap-1.5 px-2 pt-1 pb-2">
          <ColorSwatch
            name="Default"
            selected={!customColor}
            onSelect={() => setColor(projectPath, null)}
          />
          {PROJECT_COLORS.map((color) => (
            <ColorSwatch
              key={color.value}
              name={color.name}
              value={color.value}
              selected={customColor === color.value}
              onSelect={() => setColor(projectPath, color.value)}
            />
          ))}
        </div>
        <div className="flex items-center gap-2 px-2 pt-0.5 pb-1.5">
          <span
            aria-hidden
            className={cn(
              "size-2 shrink-0 rounded-sm",
              !selected && "bg-foreground/20",
            )}
            style={selected ? { backgroundColor: selected.value } : undefined}
          />
          <span className="text-body-sm text-muted-foreground">
            {selected?.name ?? "Default"}
          </span>
          <span className="flex-1" />
          <span className="text-caption text-subtle-foreground">
            applies to all workspaces
          </span>
        </div>
      </ContextMenuSubContent>
    </ContextMenuSub>
  );
}

function ColorSwatch({
  name,
  value,
  selected,
  onSelect,
}: {
  name: string;
  value?: string;
  selected: boolean;
  onSelect: () => void;
}) {
  return (
    <ContextMenuItem
      aria-label={name}
      title={name}
      data-selected={selected ? "true" : undefined}
      onClick={onSelect}
      className={cn(
        "h-6.5 justify-center rounded-md p-0",
        selected
          ? "shadow-[0_0_0_2px_var(--popover),0_0_0_3.5px_var(--foreground)]"
          : "shadow-[inset_0_0_0_1px_color-mix(in_oklch,var(--foreground)_7%,transparent)]",
        "data-highlighted:shadow-[0_0_0_2px_var(--popover),0_0_0_3.5px_var(--muted-foreground)]",
        "focus:shadow-[0_0_0_2px_var(--popover),0_0_0_3.5px_var(--muted-foreground)]",
      )}
      style={{
        backgroundColor:
          value ?? "color-mix(in oklch, var(--foreground) 22%, transparent)",
      }}
    />
  );
}
