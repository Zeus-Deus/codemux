/// <reference types="@testing-library/jest-dom/vitest" />
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { MobileInstall } from "./mobile-install";

const push = vi.hoisted(() => ({
  currentSubscription: vi.fn(),
  enablePush: vi.fn(),
  disablePush: vi.fn(),
  updatePushCategories: vi.fn(),
  isAppleMobile: vi.fn(),
  isStandalone: vi.fn(),
  pushUnavailableReason: vi.fn(),
}));
const invoke = vi.hoisted(() => vi.fn());
const defaults = { attention: true, complete: true, failure: true };
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
vi.mock("@tauri-apps/api/core", () => ({ invoke }));
vi.mock("@/remote/push", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/remote/push")>()),
  ...push,
}));

beforeEach(() => {
  vi.clearAllMocks();
  vi.stubGlobal("Notification", { permission: "granted" });
  vi.stubGlobal("isSecureContext", true);
  push.currentSubscription.mockResolvedValue(null);
  push.pushUnavailableReason.mockReturnValue(null);
  push.isStandalone.mockReturnValue(true);
  push.isAppleMobile.mockReturnValue(true);
  invoke.mockResolvedValue({});
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("keeps the home tip local and explains the Apple installation steps before opt-in", () => {
  push.isStandalone.mockReturnValue(false);
  push.pushUnavailableReason.mockReturnValue("Home Screen required");
  const open = vi.fn();
  const view = render(<MobileInstall onOpen={open} />);
  fireEvent.click(screen.getByRole("button", { name: "Add to Home Screen" }));
  expect(open).toHaveBeenCalledOnce();
  expect(push.pushUnavailableReason).not.toHaveBeenCalled();
  view.rerender(<MobileInstall />);
  expect(screen.getByText("Share")).toBeVisible();
  expect(screen.getByText(/iPadOS 16.4/)).toBeVisible();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(screen.queryByRole("button", { name: "Enable notifications" })).toBeNull();
  expect(invoke).not.toHaveBeenCalled();
  expect(push.enablePush).not.toHaveBeenCalled();
});

it("enables only on a tap and ignores stale status reads from a permission prompt", async () => {
  const slowStatus = deferred<{ categories: typeof defaults }>();
  const permission = deferred<void>();
  push.enablePush.mockReturnValueOnce(permission.promise);
  render(<MobileInstall />);
  const button = await screen.findByRole("button", { name: "Enable notifications" });
  fireEvent.click(screen.getByRole("switch", { name: "Failures" }));
  await waitFor(() => expect(button).toBeEnabled());
  expect(push.enablePush).not.toHaveBeenCalled();
  expect(push.updatePushCategories).not.toHaveBeenCalled();
  invoke.mockReturnValueOnce(slowStatus.promise);
  window.dispatchEvent(new Event("focus"));
  await waitFor(() => expect(invoke).toHaveBeenCalledTimes(2));
  fireEvent.click(button);
  expect(screen.getByRole("button", { name: "Enabling…" })).toBeDisabled();
  expect(push.enablePush).toHaveBeenCalledWith({ ...defaults, failure: false });
  window.dispatchEvent(new Event("focus"));
  await act(async () => permission.resolve());
  await act(async () => slowStatus.resolve({ categories: defaults }));
  expect(screen.getByRole("button", { name: "Turn off notifications" })).toBeEnabled();
  expect(screen.getByRole("switch", { name: "Failures" })).not.toBeChecked();
});

it("keeps the saved preference on a failed update and retries an unavailable desktop", async () => {
  push.currentSubscription.mockResolvedValue({});
  invoke.mockRejectedValueOnce(new Error("offline")).mockResolvedValue({ categories: defaults });
  push.updatePushCategories.mockRejectedValueOnce(new Error("Disconnected"));
  render(<MobileInstall />);
  fireEvent.click(await screen.findByRole("button", { name: "Try again" }));
  const failure = await screen.findByRole("switch", { name: "Failures" });
  fireEvent.click(failure);
  expect(await screen.findByRole("status")).toHaveTextContent("Disconnected");
  expect(failure).toBeChecked();
  expect(screen.getByRole("button", { name: "Send test notification" })).toBeEnabled();
  expect(invoke).not.toHaveBeenCalledWith("web_push_test");
});

it("clears the last test result if the OS revokes notification permission", async () => {
  push.currentSubscription.mockResolvedValue({});
  invoke.mockResolvedValue({ categories: defaults });
  render(<MobileInstall />);
  const test = await screen.findByRole("button", { name: "Send test notification" });
  const delivery = deferred<void>();
  invoke.mockReturnValueOnce(delivery.promise);
  fireEvent.click(test);
  expect(screen.getByRole("button", { name: "Sending…" })).toBeDisabled();
  expect(screen.getByRole("button", { name: "Turn off notifications" })).toBeDisabled();
  expect(invoke).toHaveBeenLastCalledWith("web_push_test");
  await act(async () => delivery.resolve());
  expect(screen.getByRole("status")).toHaveTextContent("Test notification sent.");
  push.pushUnavailableReason.mockReturnValue("Notifications are blocked.");
  window.dispatchEvent(new Event("focus"));
  expect(await screen.findByText("Notifications are blocked.")).toBeVisible();
  expect(screen.queryByText("Test notification sent.")).toBeNull();
  expect(screen.queryByRole("switch")).toBeNull();
  expect(invoke).toHaveBeenCalledTimes(2);
  push.pushUnavailableReason.mockReturnValue(null);
  window.dispatchEvent(new Event("focus"));
  expect(await screen.findByRole("button", { name: "Send test notification" })).toBeEnabled();
  expect(invoke).toHaveBeenLastCalledWith("web_push_status");
});

it("leaves alerts enabled when turning them off fails and allows a retry", async () => {
  push.currentSubscription.mockResolvedValue({});
  invoke.mockResolvedValue({ categories: defaults });
  push.disablePush.mockRejectedValueOnce(new Error("Desktop unavailable")).mockResolvedValueOnce(undefined);
  render(<MobileInstall />);
  const disable = await screen.findByRole("button", { name: "Turn off notifications" });
  fireEvent.click(disable);
  expect(await screen.findByRole("status")).toHaveTextContent("Desktop unavailable");
  expect(disable).toBeEnabled();
  fireEvent.click(disable);
  expect(await screen.findByRole("button", { name: "Enable notifications" })).toBeEnabled();
  expect(screen.getByRole("status")).toHaveTextContent("Notifications turned off.");
  expect(push.disablePush).toHaveBeenCalledTimes(2);
});
