import { Bug } from "lucide-react";

import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";

import { CHAT_COLUMN_INNER, CHAT_COLUMN_OUTER } from "./chat-column";

interface Props {
  onCleanup: () => void;
  busy?: boolean;
}

export function DebugCleanupBanner({ onCleanup, busy = false }: Props) {
  return (
    <div className={cn(CHAT_COLUMN_OUTER, "pb-2")}>
      <div
        className={cn(
          CHAT_COLUMN_INNER,
          "flex items-center gap-2 rounded-md border border-danger/20 bg-danger/10 px-3 py-2 text-label"
        )}
      >
        <Bug className="size-3.5 text-danger" aria-hidden />
        <span>Debug markers detected in this project.</span>
        <Button
          size="xs"
          variant="outline"
          className="ml-auto"
          onClick={onCleanup}
          disabled={busy}
        >
          {busy ? "Cleaning…" : "Clean up"}
        </Button>
      </div>
    </div>
  );
}
