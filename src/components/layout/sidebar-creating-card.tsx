import { memo } from "react";
import { ProjectTag } from "@/components/ui/project-tag";
import { PROJECT_TAG_FILL } from "./sidebar-row-parts";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { useAgentChatStore } from "@/stores/agent-chat-store";
import type { ChatDraft } from "@/stores/chat-draft-store";
import { useProjectAppearance } from "./use-project-appearance";

/** The ambient progress hairline along a card's bottom edge while a
 *  workspace is being created or its agent is starting. Shared with the real
 *  card so the hand-off keeps the same motion running. */
export function CardProgressSweep() {
  return (
    <span
      aria-hidden="true"
      className="pointer-events-none absolute inset-x-2 bottom-0 h-px overflow-hidden"
    >
      <span className="cm-sweep absolute left-0 top-0 h-px w-[38%] bg-gradient-to-r from-transparent via-muted-foreground to-transparent" />
    </span>
  );
}

/** The project's own colour, so the stand-in already wears the tag the real
 *  row will. */
function ThemedProjectTag({ name, path }: { name: string; path: string }) {
  const appearance = useProjectAppearance(path);
  return <ProjectTag name={name} color={appearance.customColor} className={PROJECT_TAG_FILL} />;
}

/**
 * Stand-in for a workspace the first prompt is creating right now.
 *
 * Sending from a new chat retires the sidebar's draft row on the spot, but
 * the workspace it becomes only reaches the snapshot seconds later (git
 * worktree, pane, session). This card fills that gap in the exact slot the
 * real card will take — newest-first, top of the active list — and copies
 * its box metrics, so the hand-off is a cross-fade rather than a jump.
 */
export const SidebarCreatingCard = memo(function SidebarCreatingCard({
  draft,
  projectName,
  projectPath,
}: {
  draft: ChatDraft;
  projectName: string;
  projectPath: string | null;
}) {
  // The prompt that was just sent — the workspace is named from it, so it is
  // the most honest title available before the backend names the real one.
  const prompt = useAgentChatStore((s) => {
    const first = s.threads[draft.threadId]?.messages.find(
      (m) => m.kind === "user_message",
    );
    return first && first.kind === "user_message" ? first.text : null;
  });
  const title = prompt?.trim().split("\n", 1)[0] || "New workspace";
  const step =
    draft.checkoutMode === "worktree"
      ? "Creating worktree…"
      : "Setting up workspace…";

  return (
    <div
      data-creating-card={draft.draftId}
      className="card-in overflow-hidden"
    >
      {/* The `card-in` grid row: no margin of its own, so it closes fully. */}
      <div>
      <div
        role="status"
        aria-label={`Creating workspace: ${title}`}
        className="relative flex select-none flex-col gap-0.75 rounded-control p-2"
      >
        <div className="flex h-5 min-w-0 items-center">
          <span className="min-w-0 truncate text-body-sm font-semibold text-foreground">
            {title}
          </span>
        </div>
        <div className="flex h-4.5 min-w-0 items-center gap-1.5 text-label">
          <span className="flex shrink-0 items-center gap-1.5 text-foreground">
            <StatusSymbol status="working" labelled={false} />
            <span className="shimmer font-medium">Creating</span>
          </span>
          {projectPath ? (
            <ThemedProjectTag name={projectName} path={projectPath} />
          ) : (
            <ProjectTag name={projectName} className={PROJECT_TAG_FILL} />
          )}
          <span className="min-w-0 truncate text-subtle-foreground">{step}</span>
        </div>
        <CardProgressSweep />
      </div>
      </div>
    </div>
  );
});
