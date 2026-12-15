import { useState } from "react";

import { isRenderableImageBlock } from "@/lib/agent-chat/tool-result-images";
import { cn } from "@/lib/utils";

const PREVIEW_LINES = 12;

interface Props {
  content: unknown;
  error?: boolean;
  text?: string;
}

export function ToolCallBlock({ content, error, text }: Props) {
  const [expanded, setExpanded] = useState(false);
  const body = text ?? contentToString(content);
  if (body.trim() === "") return null;
  const lines = body.split("\n");
  const showToggle = lines.length > PREVIEW_LINES;
  const visible =
    showToggle && !expanded ? lines.slice(0, PREVIEW_LINES).join("\n") : body;
  const hiddenCount = lines.length - PREVIEW_LINES;

  return (
    <div
      className={cn(
        "code-surface select-text rounded-md bg-soft",
        "text-foreground whitespace-pre-wrap break-words",
        error && "text-foreground",
      )}
    >
      <div className={cn("px-3 py-2.5", showToggle && "pb-1")}>
        {visible}
        {showToggle && !expanded && (
          <span className="text-subtle-foreground">{"\n"}…</span>
        )}
      </div>
      {showToggle && (
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          aria-expanded={expanded}
          className="block h-7.5 rounded-md px-3 text-left font-sans text-label font-medium text-muted-foreground transition-colors duration-100 hover:text-foreground"
        >
          {expanded ? "Show less" : `Show ${hiddenCount} more line${hiddenCount === 1 ? "" : "s"}`}
        </button>
      )}
    </div>
  );
}

function contentToString(content: unknown): string {
  if (content == null) return "";
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content
      .filter((entry) => !isRenderableImageBlock(entry))
      .map((entry) => {
        if (entry == null) return "";
        if (typeof entry === "string") return entry;
        if (
          typeof entry === "object" &&
          "text" in entry &&
          typeof (entry as { text: unknown }).text === "string"
        ) {
          return (entry as { text: string }).text;
        }
        return JSON.stringify(entry, null, 2);
      })
      .join("\n");
  }
  if (typeof content === "object") {
    const maybeText = (content as { text?: unknown }).text;
    if (typeof maybeText === "string") return maybeText;
    return JSON.stringify(content, null, 2);
  }
  return String(content);
}
