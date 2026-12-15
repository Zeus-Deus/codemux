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

it("captures an install offer before mount, consumes it once, and tracks installation", async () => {
  const { getInstallState, initializeBrowserApp, promptInstall, subscribeInstall } = await import("./pwa");
  vi.stubGlobal("matchMedia", () => ({ matches: false, addEventListener: vi.fn() }));
  const changed = vi.fn();
  const unsubscribe = subscribeInstall(changed);
  try {
    initializeBrowserApp();
    const prompt = vi.fn().mockResolvedValue(undefined);
    const offer = Object.assign(new Event("beforeinstallprompt", { cancelable: true }), {
      prompt, userChoice: Promise.resolve({ outcome: "accepted" }),
    });
    window.dispatchEvent(offer);
    expect(offer.defaultPrevented).toBe(true);
    expect(getInstallState().prompt).toBe(offer);
    const result = promptInstall();
    expect(prompt).toHaveBeenCalledOnce();
    await promptInstall();
    expect(prompt).toHaveBeenCalledOnce();
    expect(await result).toBe("accepted");
    expect(getInstallState().prompt).toBeNull();
    window.dispatchEvent(new Event("appinstalled"));
    expect(getInstallState().installed).toBe(true);
    expect(changed).toHaveBeenCalledTimes(3);
  } finally {
    unsubscribe();
    vi.unstubAllGlobals();
    delete document.documentElement.dataset.browserClient;
  }
});
