import { useEffect } from "react";

import { isRemoteClient } from "@/components/remote/is-remote-client";
import {
  describeDevice,
  newlyPendingSessionIds,
} from "@/components/settings/remote-access-utils";
import { toast } from "@/lib/toast";
import { onWebRemoteStateChanged } from "@/remote/web-remote-events";
import {
  webRemoteApproveSession,
  webRemoteRejectSession,
  webRemoteStatus,
} from "@/tauri/commands";
import type { WebRemoteSessionView, WebRemoteStatus } from "@/tauri/types";

const toastId = (sessionId: string) => `remote-pairing-${sessionId}`;

/** "Linux · Chrome" → "Chrome on Linux": prose wraps cleanly in a narrow
 *  toast, where a "·" list leaves a dangling separator at the line end. */
function platformPhrase(platform: string): string {
  const [os, browser] = platform.split(" · ");
  return browser ? `${browser} on ${os}` : os;
}

function askToApprove(session: WebRemoteSessionView): void {
  const device = describeDevice(session.name, session.user_agent);
  const how =
    session.source === "account"
      ? "Signed in with your Codemux account"
      : "Used a pairing link";
  // A browser names itself after its platform ("Chrome on Linux"), so only
  // repeat the platform when the name says something else.
  const phrase = device.platform ? platformPhrase(device.platform) : "";
  const platform = phrase === device.title ? "" : phrase;
  toast.info(`${device.title} wants to connect`, {
    id: toastId(session.id),
    duration: Infinity,
    description: platform ? `${platform}. ${how}.` : `${how}.`,
    action: {
      label: "Approve",
      onClick: () => {
        webRemoteApproveSession(session.id)
          .then((status) => {
            if (status.sessions.some((s) => s.id === session.id && s.approved)) {
              toast.success(`${device.title} can now use this desktop.`);
            } else {
              toast.error(`${device.title} is no longer waiting to connect.`);
            }
          })
          .catch((err) =>
            toast.failure(`Couldn't approve ${device.title}`, err),
          );
      },
    },
    cancel: {
      label: "Reject",
      onClick: () => {
        webRemoteRejectSession(session.id).catch((err) =>
          toast.failure(`Couldn't reject ${device.title}`, err),
        );
      },
    },
  });
}

export function useRemotePairingRequests(): void {
  useEffect(() => {
    if (isRemoteClient()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    let seeded = false;
    let previous: WebRemoteSessionView[] | null = null;
    let early: WebRemoteStatus[] = [];
    const asked = new Set<string>();

    const apply = (status: WebRemoteStatus) => {
      for (const id of asked) {
        if (status.sessions.some((s) => s.id === id && !s.approved)) continue;
        asked.delete(id);
        toast.dismiss(toastId(id));
      }
      if (previous) {
        const fresh = new Set(newlyPendingSessionIds(previous, status.sessions));
        for (const session of status.sessions) {
          if (!fresh.has(session.id)) continue;
          asked.add(session.id);
          askToApprove(session);
        }
      }
      previous = status.sessions;
    };

    const seed = (status: WebRemoteStatus | null) => {
      if (disposed || seeded) return;
      seeded = true;
      if (status) apply(status);
      for (const event of early) apply(event);
      early = [];
    };
    webRemoteStatus().then(seed, () => seed(null));
    onWebRemoteStateChanged((status) => {
      if (seeded) apply(status);
      else early.push(status);
    })
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      disposed = true;
      unlisten?.();
      for (const id of asked) toast.dismiss(toastId(id));
    };
  }, []);
}
