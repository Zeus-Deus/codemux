import { afterEach, expect, it, vi } from "vitest";
import { handleServiceWorkerMessage, setNotificationNavigator } from "./pwa";

afterEach(() => setNotificationNavigator(null));

it("hands a same-origin notification tap to the live app", () => {
  const navigate = vi.fn();
  setNotificationNavigator(navigate);
  const href = `${location.origin}/?device=a&workspace=b&pane=c`;
  handleServiceWorkerMessage({ type: "codemux:notification-click", url: href });
  expect(navigate).toHaveBeenCalledWith(new URL(href));
});

it("ignores other messages and foreign origins", () => {
  const navigate = vi.fn();
  setNotificationNavigator(navigate);
  handleServiceWorkerMessage({ type: "codemux:notification-click", url: "https://evil.test/?workspace=b" });
  handleServiceWorkerMessage({ type: "something-else", url: `${location.origin}/` });
  handleServiceWorkerMessage("codemux:notification-click");
  expect(navigate).not.toHaveBeenCalled();
});
