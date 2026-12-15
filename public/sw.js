/* No source code, credentials, API replies, or workspace data are cached. */
self.addEventListener("install", () => self.skipWaiting());
self.addEventListener("activate", (event) =>
  event.waitUntil(self.clients.claim()),
);
self.addEventListener("push", (event) => {
  let payload = {};
  try {
    payload = event.data?.json() ?? {};
  } catch {
    /* show a safe generic notification */
  }
  const url = new URL("/", self.location.origin);
  if (typeof payload.host === "string")
    url.searchParams.set("device", payload.host);
  if (typeof payload.workspace_id === "string")
    url.searchParams.set("workspace", payload.workspace_id);
  if (typeof payload.pane_id === "string")
    url.searchParams.set("pane", payload.pane_id);
  event.waitUntil(
    self.registration
      .showNotification(payload.title || "Codemux", {
        body: payload.body || "Your desktop has an update.",
        icon: "/icons/icon-256.png",
        // Android draws the status-bar badge from this image's alpha only.
        badge: "/icons/badge-96.png",
        tag: payload.tag || "codemux-update",
        // A newer event for the same tag replaces the old one; still alert.
        renotify: true,
        data: { url: url.href },
      })
      .then(updateAppBadge),
  );
});
/** Mirror the number of unread notifications on the app icon, where supported. */
async function updateAppBadge() {
  const nav = self.navigator;
  if (!nav || typeof nav.setAppBadge !== "function") return;
  try {
    const shown =
      typeof self.registration.getNotifications === "function"
        ? (await self.registration.getNotifications()).length
        : 1;
    await (shown > 0 ? nav.setAppBadge(shown) : nav.clearAppBadge?.());
  } catch {
    /* the badge is decoration */
  }
}
self.addEventListener("notificationclick", (event) => {
  event.notification.close();
  let url = new URL("/", self.location.origin);
  try {
    const candidate = new URL(event.notification.data?.url);
    if (candidate.origin === self.location.origin) url = candidate;
  } catch {
    /* safe home route */
  }
  event.waitUntil(Promise.all([
    updateAppBadge(),
    (async () => {
      const windows = await self.clients.matchAll({
        type: "window",
        includeUncontrolled: true,
      });
      // Prefer a window already on this desktop. The live page rechecks
      // the device before opening a workspace. Don't delay focus on badges.
      const device = url.searchParams.get("device");
      const target =
        windows.find((client) => client.url === url.href) ??
        windows.find((client) =>
          device && new URL(client.url).searchParams.get("device") === device) ??
        windows.find((client) => client.focused) ??
        windows.find((client) => client.visibilityState === "visible") ??
        windows[0];
      if (!target) return self.clients.openWindow(url.href);
      try {
        await target.focus();
      } catch {
        /* some browsers refuse focus; the message still routes the link */
      }
      try {
        target.postMessage({ type: "codemux:notification-click", url: url.href });
      } catch {
        // The OS may have discarded the tab between enumeration and focus.
        return self.clients.openWindow(url.href);
      }
    })(),
  ]));
});
// Same origin as the app, so the inline script can read the palette the app
// stored for its own boot and paint this page (and the status bar) in it.
const OFFLINE_PAGE = `<!doctype html>
<html lang="en">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="theme-color" content="#0c0a09">
<title>Codemux · Offline</title>
<style>
:root{--bg:#0c0a09;--fg:#fafaf9;color-scheme:dark;background:var(--bg);-webkit-text-size-adjust:100%}
body{margin:0;background:var(--bg);color:var(--fg);font:16px/1.5 system-ui,-apple-system,sans-serif;display:grid;place-items:center;min-height:100dvh;box-sizing:border-box;padding:env(safe-area-inset-top) env(safe-area-inset-right) env(safe-area-inset-bottom) env(safe-area-inset-left)}
main{max-width:28rem;padding:24px}
p{opacity:.72}
a{display:inline-block;margin-top:8px;padding:14px 20px;color:var(--bg);background:var(--fg);border-radius:12px;text-decoration:none;font-weight:600}
</style>
<script>
window.addEventListener("online", () => location.reload(), { once: true });
navigator.serviceWorker?.addEventListener("message", (event) => {
  if (event.data?.type !== "codemux:notification-click") return;
  try {
    const url = new URL(event.data.url);
    if (url.origin === location.origin) location.replace(url.href);
  } catch {}
});
try {
  const t = JSON.parse(localStorage.getItem("codemux:appearance-theme:v1") || "null");
  const ok = (v) => typeof v === "string" && CSS.supports("color", v);
  if (t && t.roles && ok(t.roles.background) && ok(t.roles.foreground)) {
    const root = document.documentElement;
    root.style.setProperty("--bg", t.roles.background);
    root.style.setProperty("--fg", t.roles.foreground);
    if (t.scheme === "light") root.style.colorScheme = "light";
    const ctx = document.createElement("canvas").getContext("2d");
    ctx.fillStyle = t.roles.background;
    ctx.fillRect(0, 0, 1, 1);
    const [r, g, b] = ctx.getImageData(0, 0, 1, 1).data;
    document.querySelector('meta[name="theme-color"]').content =
      "#" + [r, g, b].map((v) => v.toString(16).padStart(2, "0")).join("");
  }
} catch {}
</script>
<body><main><h1>You’re offline</h1><p>Reconnect to open Codemux. Your agents keep working on your desktop while it remains online.</p><a href="">Try again</a></main></body>
</html>`;
self.addEventListener("fetch", (event) => {
  if (event.request.mode !== "navigate") return;
  event.respondWith(
    fetch(event.request).catch(
      () =>
        new Response(OFFLINE_PAGE, {
          status: 503,
          headers: {
            "Content-Type": "text/html; charset=utf-8",
            "Cache-Control": "no-store",
          },
        }),
    ),
  );
});
