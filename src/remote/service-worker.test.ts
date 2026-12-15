// @vitest-environment node
import { readFileSync } from "node:fs";
import { runInNewContext } from "node:vm";
import { beforeEach, expect, it, vi } from "vitest";
const source = readFileSync(
  new URL("../../public/sw.js", import.meta.url),
  "utf8",
);
let handlers: Record<string, (event: any) => void>;
let worker: any;
const fetch = vi.fn();
beforeEach(() => {
  handlers = {};
  worker = {
    location: { origin: "https://app.codemux.org" },
    addEventListener: (name: string, callback: (event: any) => void) => {
      handlers[name] = callback;
    },
    skipWaiting: vi.fn(),
    registration: {
      showNotification: vi.fn().mockResolvedValue(undefined),
      getNotifications: vi.fn().mockResolvedValue([{}, {}]),
    },
    clients: {
      claim: vi.fn(),
      matchAll: vi.fn().mockResolvedValue([]),
      openWindow: vi.fn().mockResolvedValue(undefined),
    },
  };
  fetch.mockReset();
  runInNewContext(source, { self: worker, URL, Response, fetch });
});
it("builds a same-origin host/workspace/pane link from encrypted push data", async () => {
  let done: Promise<unknown> | undefined;
  handlers.push({
    data: {
      json: () => ({
        host: "desktop-1",
        workspace_id: "ws-1",
        pane_id: "p-1",
        title: "Ready",
        url: "https://evil.test",
      }),
    },
    waitUntil: (promise: Promise<unknown>) => {
      done = promise;
    },
  });
  await done;
  expect(worker.registration.showNotification).toHaveBeenCalledWith(
    "Ready",
    expect.objectContaining({
      data: {
        url: "https://app.codemux.org/?device=desktop-1&workspace=ws-1&pane=p-1",
      },
    }),
  );
});
it("does not navigate a notification to another origin", async () => {
  let done: Promise<unknown> | undefined;
  handlers.notificationclick({
    notification: { close: vi.fn(), data: { url: "https://evil.test" } },
    waitUntil: (promise: Promise<unknown>) => {
      done = promise;
    },
  });
  await done;
  expect(worker.clients.openWindow).toHaveBeenCalledWith(
    "https://app.codemux.org/",
  );
});
it("shows a badged, re-alerting notification and mirrors the count on the app icon", async () => {
  worker.navigator = {
    setAppBadge: vi.fn().mockResolvedValue(undefined),
    clearAppBadge: vi.fn().mockResolvedValue(undefined),
  };
  let done: Promise<unknown> | undefined;
  handlers.push({
    data: { json: () => ({ title: "Ready", tag: "pane-1" }) },
    waitUntil: (promise: Promise<unknown>) => {
      done = promise;
    },
  });
  await done;
  expect(worker.registration.showNotification).toHaveBeenCalledWith(
    "Ready",
    expect.objectContaining({
      badge: "/icons/badge-96.png",
      tag: "pane-1",
      renotify: true,
    }),
  );
  expect(worker.navigator.setAppBadge).toHaveBeenCalledWith(2);
});
it("still shows the notification where the Badging API is missing", async () => {
  let done: Promise<unknown> | undefined;
  handlers.push({
    data: { json: () => ({}) },
    waitUntil: (promise: Promise<unknown>) => {
      done = promise;
    },
  });
  await expect(done).resolves.toBeUndefined();
  expect(worker.registration.showNotification).toHaveBeenCalledOnce();
});
it("routes a tap into the open app window instead of opening a duplicate", async () => {
  const other = { url: "https://app.codemux.org/", focused: false, focus: vi.fn(), postMessage: vi.fn() };
  const visible = {
    url: "https://app.codemux.org/?device=a",
    focused: false,
    visibilityState: "visible",
    focus: vi.fn().mockResolvedValue(undefined),
    postMessage: vi.fn(),
  };
  worker.clients.matchAll.mockResolvedValue([other, visible]);
  let done: Promise<unknown> | undefined;
  handlers.notificationclick({
    notification: {
      close: vi.fn(),
      data: { url: "https://app.codemux.org/?device=a&workspace=b&pane=c" },
    },
    waitUntil: (promise: Promise<unknown>) => {
      done = promise;
    },
  });
  await done;
  expect(visible.focus).toHaveBeenCalledOnce();
  expect(visible.postMessage).toHaveBeenCalledWith({
    type: "codemux:notification-click",
    url: "https://app.codemux.org/?device=a&workspace=b&pane=c",
  });
  expect(other.postMessage).not.toHaveBeenCalled();
  expect(worker.clients.openWindow).not.toHaveBeenCalled();
});
it("prefers an exact matching destination and routes even when focus is refused", async () => {
  const focus = vi.fn().mockRejectedValue(new Error("not allowed"));
  const postMessage = vi.fn();
  worker.clients.matchAll.mockResolvedValue([
    { url: "https://app.codemux.org/", focused: true, focus: vi.fn(), postMessage: vi.fn() },
    { url: "https://app.codemux.org/?device=a&workspace=b", focus, postMessage },
  ]);
  let done: Promise<unknown> | undefined;
  handlers.notificationclick({
    notification: {
      close: vi.fn(),
      data: { url: "https://app.codemux.org/?device=a&workspace=b" },
    },
    waitUntil: (promise: Promise<unknown>) => {
      done = promise;
    },
  });
  await done;
  expect(focus).toHaveBeenCalledOnce();
  expect(postMessage).toHaveBeenCalledOnce();
  expect(worker.clients.openWindow).not.toHaveBeenCalled();
});
it("shows an offline screen without caching workspace data and leaves API requests alone", async () => {
  fetch.mockRejectedValue(new Error("offline"));
  let response: Promise<Response> | undefined;
  handlers.fetch({
    request: { mode: "navigate" },
    respondWith: (promise: Promise<Response>) => {
      response = promise;
    },
  });
  const result = await response!;
  expect(result.status).toBe(503);
  expect(result.headers.get("Cache-Control")).toBe("no-store");
  const html = await result.text();
  expect(html).toContain("You’re offline");
  // Themed from the app's stored palette and clear of the notch.
  expect(html).toContain("codemux:appearance-theme:v1");
  expect(html).toContain("env(safe-area-inset-top)");
  expect(html).toContain('addEventListener("online"');
  expect(html).toContain("codemux:notification-click");
  const respondWith = vi.fn();
  handlers.fetch({ request: { mode: "cors" }, respondWith });
  expect(respondWith).not.toHaveBeenCalled();
});

it("reuses the requested desktop before the frontmost window and recovers if it was discarded", async () => {
  const front = { url: "https://app.codemux.org/?device=a", focused: true, focus: vi.fn() };
  const target = {
    url: "https://app.codemux.org/?device=b",
    focus: vi.fn(),
    postMessage: vi.fn(() => { throw new Error("Discarded"); }),
  };
  worker.clients.matchAll.mockResolvedValue([front, target]);
  const url = "https://app.codemux.org/?device=b&workspace=chat";
  let done: Promise<unknown> | undefined;
  handlers.notificationclick({
    notification: { close: vi.fn(), data: { url } },
    waitUntil: (promise: Promise<unknown>) => { done = promise; },
  });
  await done;
  expect(front.focus).not.toHaveBeenCalled();
  expect(target.focus).toHaveBeenCalledOnce();
  expect(worker.clients.openWindow).toHaveBeenCalledWith(url);
});
