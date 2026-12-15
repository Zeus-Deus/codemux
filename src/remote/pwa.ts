export interface InstallPrompt extends Event {
  prompt(): Promise<void>;
  userChoice: Promise<{ outcome: string }>;
}
let installPrompt: InstallPrompt | null = null;
export function pendingInstallPrompt() {
  return installPrompt;
}
export function clearInstallPrompt() {
  installPrompt = null;
}

type NotificationNavigator = (url: URL) => void;
let notificationNavigator: NotificationNavigator | null = null;
export function setNotificationNavigator(navigate: NotificationNavigator | null) {
  notificationNavigator = navigate;
}
export function handleServiceWorkerMessage(data: unknown) {
  if (!data || typeof data !== "object") return;
  const message = data as { type?: unknown; url?: unknown };
  if (message.type !== "codemux:notification-click" || typeof message.url !== "string") return;
  let url: URL;
  try {
    url = new URL(message.url);
  } catch {
    return;
  }
  if (url.origin !== location.origin) return;
  if (notificationNavigator) notificationNavigator(url);
  else location.assign(url.href);
}

function clearAppBadge() {
  if (document.visibilityState !== "visible") return;
  const nav = navigator as Navigator & { clearAppBadge?: () => Promise<void> };
  void nav.clearAppBadge?.().catch(() => {});
}

export function initializeBrowserApp() {
  if ("__TAURI_INTERNALS__" in window) return;
  window.addEventListener("beforeinstallprompt", (event) => {
    event.preventDefault();
    installPrompt = event as InstallPrompt;
  });
  window.addEventListener("appinstalled", clearInstallPrompt);
  document.documentElement.dataset.browserClient = "true";
  const media = matchMedia("(max-width: 1023px)");
  const update = () => {
    if (media.matches) document.documentElement.dataset.mobile = "true";
    else delete document.documentElement.dataset.mobile;
  };
  update();
  media.addEventListener("change", update);
  clearAppBadge();
  document.addEventListener("visibilitychange", clearAppBadge);
  if ("serviceWorker" in navigator) {
    navigator.serviceWorker.addEventListener("message", (event) =>
      handleServiceWorkerMessage(event.data),
    );
  }
  if (
    window.isSecureContext &&
    "serviceWorker" in navigator &&
    !import.meta.env.DEV
  ) {
    void navigator.serviceWorker
      .register("/sw.js", { scope: "/", updateViaCache: "none" })
      .catch((error) => console.warn("Web app registration failed", error));
  }
}
