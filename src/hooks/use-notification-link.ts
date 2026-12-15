import { useEffect, useRef } from "react";
import { useAppStore } from "@/stores/app-store";
import { remoteViewHost } from "@/remote/client-view";
import { setNotificationNavigator } from "@/remote/pwa";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { canFollowNotification, openNotificationTarget } from "@/lib/open-notification-target";
import { toast } from "@/lib/toast";

/** Open the agent a `?workspace=…&pane=…&device=…` link points at. Returns
 *  false when the link belongs to another desktop. */
function openLink(params: URLSearchParams): Promise<boolean> | false {
  const workspace = params.get("workspace");
  if (!workspace) return false;
  if (params.get("device") && params.get("device") !== remoteViewHost()) return false;
  return openNotificationTarget({
    workspace_id: workspace,
    pane_id: params.get("pane") ?? "",
  });
}

/** Remote clients: open the agent a web-push deep link points at, whether it
 *  arrived in the launch URL or as a tap on an already open window. */
export function useNotificationLink() {
  const ready = useAppStore((s) => s.appState !== null);
  const handled = useRef(false);
  useEffect(() => {
    if (!ready || !isRemoteClient()) return;
    // A tap while this window is open: the service worker focused it instead
    // of opening a second one. Another desktop's link has to go back through
    // device selection, which only a fresh load runs.
    setNotificationNavigator((url) => {
      if (!url.searchParams.get("workspace")) return;
      if (openLink(url.searchParams) === false && canFollowNotification({ switchDesktop: true })) {
        location.assign(url.href);
      }
    });
    return () => setNotificationNavigator(null);
  }, [ready]);
  useEffect(() => {
    if (!ready || handled.current || !isRemoteClient()) return;
    const params = new URLSearchParams(location.search);
    if (!params.get("workspace")) return;
    handled.current = true;
    const opening = openLink(params);
    if (opening === false) {
      toast.info(
        "This notification belongs to another desktop. Open its device to continue.",
      );
      return;
    }
    // Consume this launch intent before mobile history adds a chat entry.
    // A slow response mustn't leave an actionable link behind on Back.
    const url = new URL(location.href);
    url.searchParams.delete("workspace");
    url.searchParams.delete("pane");
    history.replaceState(history.state, "", url);
  }, [ready]);
}
