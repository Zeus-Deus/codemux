import { Spinner } from "@/components/ui/spinner";
import { useDelayedPending } from "@/hooks/use-delayed-pending";
import { useActiveChatTasks } from "@/hooks/use-active-chat-tasks";
import { usePrWatch } from "@/hooks/use-pr-watch";
import {
  PR_WATCH_TONE_CLASS,
  canWatchPr,
  describePrWatch,
  watchTargetThreadId,
  workspaceChatThreadIds,
} from "@/lib/pr-watch";
import { cn } from "@/lib/utils";
import type { WorkspaceSnapshot } from "@/tauri/types";

import { DETAILS_KEY, DETAILS_ROW, DETAILS_TRAILING, DETAILS_VALUE } from "./styles";

export function PrWatchRow({ workspace }: { workspace: WorkspaceSnapshot }) {
  const { threadId: focused } = useActiveChatTasks(workspace);
  const threadId = watchTargetThreadId(workspace, focused);
  return (
    <>
      <TargetWatchRow workspace={workspace} threadId={threadId} />
      {workspaceChatThreadIds(workspace)
        .filter((id) => id !== threadId)
        .map((id) => (
          <OtherChatWatchRow key={id} threadId={id} />
        ))}
    </>
  );
}

function TargetWatchRow({
  workspace,
  threadId,
}: {
  workspace: WorkspaceSnapshot;
  threadId: string | null;
}) {
  const { watch, load, busy, toggle } = usePrWatch(threadId);
  const showBusy = useDelayedPending(busy);
  if (!canWatchPr(workspace) && watch?.status !== "active") return null;

  const view = describePrWatch(watch);
  const loaded = load === "loaded";
  const title = !threadId
    ? "Open an agent chat in this workspace to watch its pull request"
    : load === "failed"
      ? "Couldn't read the watch status. Click to try again."
      : loaded
        ? view.title
        : "Reading the watch status…";
  return (
    <button
      type="button"
      data-testid="workspace-details-pr-watch"
      disabled={!threadId || load === "loading" || busy}
      onClick={() => toggle(workspace.pr_number)}
      className={DETAILS_ROW}
      title={title}
      aria-pressed={loaded ? view.active : undefined}
    >
      <span className={DETAILS_KEY}>Watch</span>
      <span className={DETAILS_VALUE}>CI &amp; reviews</span>
      <span
        className={cn(
          DETAILS_TRAILING,
          load === "failed" ? "text-bad" : PR_WATCH_TONE_CLASS[view.tone],
        )}
      >
        {showBusy ? (
          <Spinner immediate className="size-3" />
        ) : load === "failed" ? (
          "Retry"
        ) : loaded ? (
          view.label
        ) : (
          "…"
        )}
      </span>
    </button>
  );
}

function OtherChatWatchRow({ threadId }: { threadId: string }) {
  const { watch, busy, toggle } = usePrWatch(threadId);
  const showBusy = useDelayedPending(busy);
  if (watch?.status !== "active") return null;
  const view = describePrWatch(watch);
  return (
    <button
      type="button"
      data-testid="workspace-details-pr-watch-other"
      disabled={busy}
      onClick={() => toggle()}
      className={DETAILS_ROW}
      title={`Another chat in this workspace is watching #${watch.pr_number}. Click to stop.`}
      aria-pressed
    >
      <span className={DETAILS_KEY}>Watch</span>
      <span className={DETAILS_VALUE}>#{watch.pr_number} · other chat</span>
      <span className={cn(DETAILS_TRAILING, PR_WATCH_TONE_CLASS[view.tone])}>
        {showBusy ? <Spinner immediate className="size-3" /> : view.label}
      </span>
    </button>
  );
}
