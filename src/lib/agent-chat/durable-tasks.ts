import { useEffect, useState } from "react";
import { getDurableTaskContext, type DurableTaskContext } from "@/tauri/tasks";
import { listen } from "@tauri-apps/api/event";

export type {
  ChildOrigin,
  DurableTask,
  DurableTaskContext,
  PendingTaskQuestion,
  PendingTaskRequest,
} from "@/tauri/tasks";

const EMPTY: DurableTaskContext = { tasks: [], origin: null };

export function useDurableTasks(
  threadId: string | null | undefined,
): DurableTaskContext {
  const [value, setValue] = useState<{
    thread: string;
    context: DurableTaskContext;
  } | null>(null);
  useEffect(() => {
    if (!threadId) return;
    let disposed = false;
    let revision = 0;
    const reload = () => {
      const current = ++revision;
      void getDurableTaskContext(threadId)
        .then((context) => {
          if (!disposed && current === revision)
            setValue({ thread: threadId, context });
        })
        .catch(() => {});
    };
    const unlisten = listen<{ parent_thread_id: string }>(
      "delegation-changed",
      (event) => {
        if (event.payload.parent_thread_id === threadId) reload();
      },
    );
    void unlisten
      .then(() => {
        if (!disposed) reload();
      })
      .catch(() => reload());
    return () => {
      disposed = true;
      void unlisten.then((stop) => stop()).catch(() => {});
    };
  }, [threadId]);
  return value && value.thread === threadId ? value.context : EMPTY;
}
