import type { ReactNode } from "react";
import type { DiffLine } from "@/lib/diff-parser";

export interface DiffRowStyle {
  bgClass: string;
  prefixChar: string;
  prefixColor: string;
  isOursMarker: boolean;
  isTheirsMarker: boolean;
}

export function diffRowStyle(line: DiffLine): DiffRowStyle {
  const isOursMarker = line.content.startsWith("<<<<<<<");
  const isSeparator =
    line.content.startsWith("=======") && !line.content.startsWith("========");
  const isTheirsMarker = line.content.startsWith(">>>>>>>");
  const isConflictMarker = isOursMarker || isSeparator || isTheirsMarker;

  return {
    bgClass: isOursMarker
      ? "bg-needs-you-soft border-l-2 border-needs-you"
      : isTheirsMarker
        ? "bg-accent-violet/15 border-l-2 border-accent-violet"
        : isSeparator
          ? "bg-sel border-l-2 border-muted-foreground"
          : line.type === "add"
            ? "bg-ok-soft"
            : line.type === "del"
              ? "bg-bad-soft"
              : "",
    prefixChar: line.type === "add" ? "+" : line.type === "del" ? "-" : " ",
    prefixColor: isConflictMarker
      ? "text-muted-foreground"
      : line.type === "add"
        ? "text-ok"
        : line.type === "del"
          ? "text-bad"
          : "text-muted-foreground",
    isOursMarker,
    isTheirsMarker,
  };
}

export type DiffRowSide = "LEFT" | "RIGHT";

export function sideOf(line: DiffLine): DiffRowSide {
  return line.type === "del" ? "LEFT" : "RIGHT";
}

export function lineNumberOn(line: DiffLine, side: DiffRowSide): number | null {
  return side === "LEFT" ? line.oldLine : line.newLine;
}

export interface DiffSelection {
  isSelected: (line: DiffLine, side: DiffRowSide) => boolean;
  onSelect: (line: DiffLine, side: DiffRowSide, shiftKey: boolean) => void;
  renderUnder?: (line: DiffLine, side: DiffRowSide) => ReactNode;
}

export const SELECTED_ROW_CLASS = "bg-sel border-l-2 border-foreground";
export const SELECTED_NUMBER_CLASS = "text-foreground";
