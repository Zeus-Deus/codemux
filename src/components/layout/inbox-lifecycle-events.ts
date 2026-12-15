export type InboxLifecycleEvent =
  | { kind: "resurfaced"; workspaceId: string }
  | {
      kind: "woke";
      workspaceId: string;
      reason: "activity" | "timer";
      wasPinned: boolean;
    }
  | { kind: "auto-settled"; workspaceId: string };

const listeners = new Set<(event: InboxLifecycleEvent) => void>();

export function subscribeInboxLifecycle(
  listener: (event: InboxLifecycleEvent) => void,
): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function emitInboxLifecycle(event: InboxLifecycleEvent): void {
  for (const listener of listeners) listener(event);
}
