import { cleanup, renderHook } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useNotificationLink } from "./use-notification-link";
import { handleServiceWorkerMessage } from "@/remote/pwa";
import { canFollowNotification, openNotificationTarget } from "@/lib/open-notification-target";

vi.mock("@/stores/app-store", () => ({ useAppStore: () => true }));
vi.mock("@/components/remote/is-remote-client", () => ({ isRemoteClient: () => true }));
vi.mock("@/remote/client-view", () => ({ remoteViewHost: () => "desk-1" }));
vi.mock("@/lib/open-notification-target", () => ({
  openNotificationTarget: vi.fn().mockResolvedValue(true),
  canFollowNotification: vi.fn().mockReturnValue(false),
}));
vi.mock("@/lib/toast", () => ({ toast: { info: vi.fn() } }));

afterEach(() => {
  cleanup();
  history.replaceState(null, "", "/");
  vi.clearAllMocks();
});

describe("notification links", () => {
  it("removes the launch intent before a slow workspace switch can add history entries", () => {
    vi.mocked(openNotificationTarget).mockReturnValueOnce(new Promise(() => {}));
    history.replaceState({ existing: true }, "", "/?device=desk-1&workspace=sample&pane=agent#other");
    const { rerender } = renderHook(useNotificationLink);
    expect(openNotificationTarget).toHaveBeenCalledWith({ workspace_id: "sample", pane_id: "agent" });
    expect(location.search).toBe("?device=desk-1");
    expect(location.hash).toBe("#other");
    expect(history.state).toEqual({ existing: true });
    rerender();
    expect(openNotificationTarget).toHaveBeenCalledOnce();
  });

  it("does not switch devices past an unsaved form, then routes a live tap for this desktop", () => {
    renderHook(useNotificationLink);
    const tap = (id: string) => handleServiceWorkerMessage({
      type: "codemux:notification-click",
      url: new URL(`/?device=${id}&workspace=local`, location.href).href,
    });
    tap("desk-2");
    expect(openNotificationTarget).not.toHaveBeenCalled();
    expect(canFollowNotification).toHaveBeenCalledWith({ switchDesktop: true });
    tap("desk-1");
    expect(openNotificationTarget).toHaveBeenCalledWith({ workspace_id: "local", pane_id: "" });
  });
});
