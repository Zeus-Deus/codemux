import { Check, Code2, FileJson, Square } from "lucide-react";
import { cn } from "@/lib/utils";

export type ThemeImportSourceKind = "vscode" | "shadcn" | "file";

const SOURCES: {
  kind: ThemeImportSourceKind;
  label: string;
  icon: React.ComponentType<{ className?: string }>;
}[] = [
  { kind: "vscode", label: "VS Code", icon: Code2 },
  { kind: "shadcn", label: "shadcn / Tailwind", icon: Square },
  { kind: "file", label: "A .codemux-theme file", icon: FileJson },
];

export function ThemeImportSourcePicker({
  value,
  onChange,
}: {
  value: ThemeImportSourceKind;
  onChange: (kind: ThemeImportSourceKind) => void;
  onApply?: (text: string) => void;
}) {
  return (
    <div className="flex flex-col gap-1.75">
      <span className="text-body-sm font-semibold text-muted-foreground">
        Where is it from?
      </span>
      <div
        role="radiogroup"
        aria-label="Theme source"
        className="flex flex-col gap-px"
      >
        {SOURCES.map(({ kind, label, icon: Icon }) => {
          const selected = value === kind;
          return (
            <button
              key={kind}
              type="button"
              role="radio"
              aria-checked={selected}
              onClick={() => onChange(kind)}
              className={cn(
                "flex h-8 items-center gap-2.5 rounded-control px-2.5 text-left transition-colors duration-100",
                selected ? "bg-sel" : "hover:bg-sel",
              )}
            >
              <Icon
                className={cn(
                  "size-3.5 flex-none",
                  selected ? "text-foreground" : "text-muted-foreground",
                )}
              />
              <span
                className={cn(
                  "flex-1 truncate text-body-sm",
                  selected ? "font-semibold text-foreground" : "text-muted-foreground",
                )}
              >
                {label}
              </span>
              {selected && <Check className="size-3 flex-none text-foreground" />}
            </button>
          );
        })}
      </div>
    </div>
  );
}
