import { useState } from "react";
import { toast } from "sonner";
import { X } from "lucide-react";

import { agentChatStartFreshWithSummary } from "@/tauri/commands";

const CONTINUED = "Context full — continued in a fresh session with recent history";

export function ContextHandoffDivider() {
  return (
    <div
      role="separator"
      aria-label={CONTINUED}
      className="flex items-center gap-3 py-1 text-center text-label text-subtle-foreground"
    >
      <span aria-hidden className="h-px min-w-4 flex-1 bg-line" />
      <span className="min-w-0">{CONTINUED}</span>
      <span aria-hidden className="h-px min-w-4 flex-1 bg-line" />
    </div>
  );
}

export function ContextHandoffFailure({
  threadId,
  turnId,
}: {
  threadId?: string | null;
  turnId: string;
}) {
  const [starting, setStarting] = useState(false);

  async function startFresh() {
    if (!threadId || starting) return;
    setStarting(true);
    try {
      await agentChatStartFreshWithSummary(threadId, turnId);
    } catch (error) {
      toast.error("Could not start a fresh session", { description: String(error) });
    } finally {
      setStarting(false);
    }
  }

  return (
    <div className="flex min-w-0 items-start gap-2.5 py-0.5 text-body-sm text-muted-foreground">
      <X className="mt-0.75 size-3.5 shrink-0 text-bad" aria-hidden />
      <div className="min-w-0">
        <p>Context is full. Your message is saved in this chat.</p>
        {threadId && turnId && (
          <button
            type="button"
            disabled={starting}
            onClick={() => void startFresh()}
            className="rounded-sm font-medium text-foreground underline underline-offset-2 focus-visible:outline-2 focus-visible:outline-ring disabled:opacity-50"
          >
            {starting ? "Starting fresh session…" : "Start fresh with summary"}
          </button>
        )}
      </div>
    </div>
  );
}
