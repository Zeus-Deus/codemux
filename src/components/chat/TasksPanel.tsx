import { Check, CircleCheck, Copy } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";

import { ScrollArea } from "@/components/ui/scroll-area";
import { Spinner } from "@/components/ui/spinner";
import { cn } from "@/lib/utils";
import { StatusIndicator, type StatusKind } from "@/components/ui/status-indicator";
import type { TaskSnapshotItem, TasksSnapshot } from "@/tauri/events";
import { withTimeFormat } from "@/lib/time-format";

/** Overall run state, derived from the rows: every row done → complete;
 *  any row in progress → working; otherwise the plan is still queued. */
type RunState = "queued" | "working" | "complete";

function runStateOf(snapshot: TasksSnapshot): RunState {
  const total = snapshot.tasks.length;
  const completed = snapshot.tasks.filter(
    (task) => task.status === "completed",
  ).length;
  if (total > 0 && completed === total) return "complete";
  if (snapshot.tasks.some((task) => task.status === "in_progress"))
    return "working";
  return "queued";
}

const RUN_STATE_LABEL: Record<RunState, string> = {
  queued: "Queued",
  working: "Working",
  complete: "Complete",
};

const RUN_STATE_STATUS: Record<RunState, StatusKind> = {
  queued: "idle",
  working: "working",
  complete: "done",
};

function StatusGlyph({ task }: { task: TaskSnapshotItem }) {
  if (task.status === "completed") {
    return (
      <CircleCheck
        className="size-4 text-ok"
        aria-hidden
      />
    );
  }
  if (task.status === "in_progress") {
    return (
      <Spinner
        className="size-3.5 text-foreground"
        role="presentation"
        aria-hidden
      />
    );
  }
  return (
    <span
      className="size-2.5 rounded-full border-[1.5px] border-line-strong"
      aria-hidden
    />
  );
}

/** Snapshot → markdown checklist, for the footer's Copy action. */
export function tasksToMarkdown(snapshot: TasksSnapshot): string {
  const lines = snapshot.tasks.map(
    (task) => `- [${task.status === "completed" ? "x" : " "}] ${task.title}`,
  );
  return (snapshot.explanation ? [snapshot.explanation, ""] : [])
    .concat(lines)
    .join("\n");
}

export function TasksPanel({
  snapshot,
  updatedAt = null,
}: {
  snapshot: TasksSnapshot;
  /** Clock time (ms) the snapshot was last applied; null hides the caption. */
  updatedAt?: number | null;
}) {
  const total = snapshot.tasks.length;
  const completed = snapshot.tasks.filter(
    (task) => task.status === "completed",
  ).length;
  const progress = total === 0 ? 0 : Math.round((completed / total) * 100);
  const runState = runStateOf(snapshot);
  const titleById = new Map(
    snapshot.tasks.map((task) => [task.task_id, task.title]),
  );

  return (
    <div
      className="flex h-full min-h-0 flex-col bg-background"
      data-testid="tasks-panel"
    >
      {/* Header earns its space: run state + counts + freshness on one
          line over a 3px tone-colored bar. The tab already says "Tasks",
          so the header doesn't restate it. */}
      <div className="shrink-0 px-3.5 pb-2 pt-3">
        <div className="mb-2 flex items-center gap-2.5">
          <span data-testid="tasks-status-badge" className="inline-flex">
            <StatusIndicator
              showLabel
              status={RUN_STATE_STATUS[runState]}
              label={RUN_STATE_LABEL[runState]}
              className="text-label"
            />
          </span>
          <span className="min-w-0 flex-1 text-label tabular-nums text-subtle-foreground">
            {completed}/{total} done
          </span>
          {updatedAt != null && (
            <span className="shrink-0 text-caption tabular-nums text-subtle-foreground">
              {new Date(updatedAt).toLocaleTimeString(
                [],
                withTimeFormat({
                  hour: "numeric",
                  minute: "2-digit",
                  second: "2-digit",
                }),
              )}
            </span>
          )}
        </div>
        <div
          className="h-1 overflow-hidden rounded-full bg-line-strong"
          role="progressbar"
          aria-label="Task progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
        >
          <div
            className={cn(
              "h-full rounded-full bg-muted-foreground transition-[width] duration-250",
            )}
            style={{ width: `${progress}%` }}
          />
        </div>
      </div>

      <ScrollArea className="min-h-0 flex-1">
        <div className="px-2.5 py-3">
          {/* One-line intent in the agent's words — what makes an old
              list legible when scrolling back. */}
          {snapshot.explanation && (
            <p className="mx-1.5 mb-3 text-label leading-relaxed text-muted-foreground">
              {snapshot.explanation}
            </p>
          )}
          <ol className="flex flex-col gap-0.5" aria-label="Agent task list">
            {snapshot.tasks.map((task, index) => {
              const blockers = task.blocked_by
                .map((id) => titleById.get(id) ?? id)
                .filter(Boolean);
              return (
                <li
                  key={task.task_id}
                  className={cn(
                    "flex items-start gap-2 rounded-sm px-2 py-1.5 transition-colors duration-150 hover:bg-sel",
                  )}
                >
                  <span className="mt-[3px] flex size-4 shrink-0 items-center justify-center">
                    <StatusGlyph task={task} />
                  </span>
                  <span className="mt-0.5 w-4 shrink-0 text-right text-caption tabular-nums leading-4 text-subtle-foreground">
                    {index + 1}
                  </span>
                  <div className="min-w-0 flex-1">
                    <p
                      className={cn(
                        "text-body leading-5",
                        task.status === "completed" &&
                          "text-subtle-foreground line-through decoration-line-strong",
                        task.status === "in_progress" && "font-medium text-foreground",
                        task.status === "pending" && "text-muted-foreground",
                      )}
                    >
                      {task.title}
                    </p>
                    {task.detail && task.detail !== task.title && (
                      <p className="mt-0.5 text-label leading-relaxed text-muted-foreground">
                        {task.detail}
                      </p>
                    )}
                    {blockers.length > 0 && (
                      <p className="mt-1 text-label leading-relaxed text-muted-foreground">
                        Blocked by {blockers.join(", ")}
                      </p>
                    )}
                  </div>
                </li>
              );
            })}
          </ol>
        </div>
      </ScrollArea>

    </div>
  );
}

/**
 * The tasks pane's actions, rendered into the deck tab row's pane-action
 * slot: Copy-as-markdown, which used to sit in this panel's own footer.
 *
 * The "updates live" caption that travelled with it is gone. It shared the
 * row with the tabs after the deck collapsed to a single band, and the
 * status foot below already reports the live figure it was promising
 * ("3 of 4 done · 1 working").
 */
export function TasksPaneActions({ snapshot }: { snapshot: TasksSnapshot }) {
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<number | null>(null);
  useEffect(
    () => () => {
      if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
    },
    [],
  );
  const handleCopy = useCallback(() => {
    void navigator.clipboard
      ?.writeText(tasksToMarkdown(snapshot))
      .then(() => {
        setCopied(true);
        if (copyTimer.current != null) window.clearTimeout(copyTimer.current);
        copyTimer.current = window.setTimeout(() => setCopied(false), 1500);
      })
      .catch(() => {
        /* best-effort */
      });
  }, [snapshot]);

  return (
    <>
      <button
        type="button"
        onClick={handleCopy}
        data-testid="tasks-copy"
        className="inline-flex h-6 shrink-0 items-center gap-1.5 rounded-md px-2 text-label font-semibold text-subtle-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
      >
        {copied ? (
          <Check className="size-3" aria-hidden />
        ) : (
          <Copy className="size-3" aria-hidden />
        )}
        {copied ? "Copied" : "Copy"}
      </button>
    </>
  );
}
