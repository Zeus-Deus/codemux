import { useEffect, useState } from "react";

import { useRemoteReconnectEpoch } from "@/remote/remote-connection-store";
import { agentSecretRequests } from "@/tauri/commands";
import { onSecretRequestsChanged } from "@/tauri/events";
import type { SecretRequest } from "@/tauri/types";

export function useSecretRequests(threadId: string | null): SecretRequest[] {
  const [requests, setRequests] = useState<SecretRequest[]>([]);
  const reconnectEpoch = useRemoteReconnectEpoch();

  useEffect(() => {
    setRequests([]);
    if (!threadId) return;
    let live = true;
    let evented = false;
    let unlisten: (() => void) | undefined;
    void onSecretRequestsChanged((payload) => {
      if (!live || payload.thread_id !== threadId) return;
      evented = true;
      setRequests(payload.requests);
    })
      .then((fn) => {
        if (!live) {
          fn();
          return;
        }
        unlisten = fn;
        return agentSecretRequests(threadId).then((list) => {
          if (live && !evented) setRequests(list);
        });
      })
      .catch(() => {
        /* No backend (tests, storybook): there are no cards to show. */
      });
    return () => {
      live = false;
      unlisten?.();
    };
  }, [threadId, reconnectEpoch]);

  return requests;
}
