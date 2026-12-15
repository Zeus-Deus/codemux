import { useEffect, useRef, useState, useSyncExternalStore } from "react";
import { invoke } from "@tauri-apps/api/core";
import { Bell, ChevronRight, Download, Share, SquarePlus, X } from "lucide-react";
import { Switch } from "@/components/ui/switch";
import { getInstallState, promptInstall, subscribeInstall } from "@/remote/pwa";
import { useRemoteReconnectEpoch } from "@/remote/remote-connection-store";
import {
  currentSubscription,
  defaultCategories,
  disablePush,
  enablePush,
  isAppleMobile,
  isStandalone,
  pushUnavailableReason,
  updatePushCategories,
  type PushCategories,
} from "@/remote/push";

const dismissalKey = "codemux.install.dismissed";

function InstallTip({ onOpen }: { onOpen: () => void }) {
  const [dismissed, setDismissed] = useState(() => {
    try {
      return localStorage.getItem(dismissalKey) === "true";
    } catch {
      return false;
    }
  });
  if (dismissed) return null;
  return (
    <div className="mobile-install-tip">
      <button onClick={onOpen}>
        <Download size={18} aria-hidden />
        <span>Add to Home Screen</span>
        <ChevronRight size={16} aria-hidden />
      </button>
      <button
        aria-label="Dismiss installation tip"
        onClick={() => {
          setDismissed(true);
          try {
            localStorage.setItem(dismissalKey, "true");
          } catch {
            // The hint stays dismissed for this visit in private browsing.
          }
        }}
      >
        <X size={16} aria-hidden />
      </button>
    </div>
  );
}

export function MobileInstall({ onOpen }: { onOpen?: () => void }) {
  const { installed, prompt } = useSyncExternalStore(subscribeInstall, getInstallState);
  const [installMessage, setInstallMessage] = useState("");
  const canInstall = window.isSecureContext && !isStandalone() && !installed;
  // The home hint never needs to contact the host or inspect push permissions.
  if (onOpen) return canInstall ? <InstallTip onOpen={onOpen} /> : null;

  return (
    <div className="mobile-install">
      {canInstall && !installMessage && (
        <section>
          <h3><Download size={18} aria-hidden />Add to Home Screen</h3>
          {isAppleMobile() ? (
            <ol>
              <li><Share aria-hidden /><span>Open the <strong>Share</strong> menu in Safari.</span></li>
              <li><SquarePlus aria-hidden /><span>Choose <strong>Add to Home Screen</strong>. If you see <strong>Open as Web App</strong>, leave it on.</span></li>
              <li><img src="/icons/apple-touch-icon-180.png" alt="" /><span>Tap <strong>Add</strong>, then open Codemux from its new icon.</span></li>
            </ol>
          ) : prompt ? (
            <button
              className="mobile-primary"
              onClick={async () => {
                try {
                  const outcome = await promptInstall();
                  if (outcome === "accepted") setInstallMessage("Open Codemux from its new icon.");
                } catch {
                  setInstallMessage("The install prompt couldn’t open. Use your browser menu instead.");
                }
              }}
            >
              Install Codemux
            </button>
          ) : (
            <p>In your browser menu, choose <strong>Install app</strong> or <strong>Add to Home screen</strong>. Open Codemux from its new icon.</p>
          )}
        </section>
      )}
      {installMessage && <p role="status">{installMessage}</p>}
      <NotificationSettings />
    </div>
  );
}

const alerts = [
  ["attention", "Questions and approvals"],
  ["complete", "Ready for review"],
  ["failure", "Failures"],
] as const;

type PushAction = "enable" | "disable" | "test" | "preferences";

function NotificationSettings() {
  const [reason, setReason] = useState(pushUnavailableReason);
  const [enabled, setEnabled] = useState<boolean | null>(null);
  const [categories, setCategories] = useState<PushCategories>(defaultCategories);
  const [message, setMessage] = useState("");
  const [unreachable, setUnreachable] = useState(false);
  const [pending, setPending] = useState<PushAction | null>(null);
  const busy = pending !== null;
  const [retry, setRetry] = useState(0);
  const reconnect = useRemoteReconnectEpoch();
  const version = useRef(0);
  const updating = useRef(false);

  useEffect(() => {
    let frame: number | null = null;
    function schedule() {
      if (frame === null) frame = requestAnimationFrame(refresh);
    }
    function refresh() {
      frame = null;
      if (updating.current || document.visibilityState === "hidden") return;
      const request = ++version.current;
      const unavailable = pushUnavailableReason();
      setReason(unavailable);
      setMessage("");
      if (unavailable) {
        setEnabled(null);
        setUnreachable(false);
        return;
      }
      void Promise.all([
        currentSubscription(),
        invoke<{ categories?: PushCategories }>("web_push_status"),
      ]).then(([subscription, status]) => {
        if (version.current !== request) return;
        setUnreachable(false);
        setEnabled(Boolean(subscription && status.categories && Notification.permission === "granted"));
        if (status.categories) setCategories(status.categories);
      }).catch(() => {
        if (version.current !== request) return;
        setEnabled(null);
        setUnreachable(true);
      });
    }
    schedule();
    window.addEventListener("focus", schedule);
    document.addEventListener("visibilitychange", schedule);
    return () => {
      if (frame !== null) cancelAnimationFrame(frame);
      version.current++;
      window.removeEventListener("focus", schedule);
      document.removeEventListener("visibilitychange", schedule);
    };
  }, [retry, reconnect]);

  async function update(kind: PushAction, action: () => Promise<void>) {
    if (updating.current) return;
    // A permission prompt can refocus the app before the host has saved
    // the subscription. Ignore stale status reads until this write settles.
    updating.current = true;
    version.current++;
    setPending(kind);
    setMessage("");
    try {
      await action();
    } catch (error) {
      const unavailable = pushUnavailableReason();
      setReason(unavailable);
      if (!unavailable) setMessage(error instanceof Error ? error.message : String(error));
    } finally {
      updating.current = false;
      setPending(null);
    }
  }

  return (
    <section aria-busy={busy}>
      <h3><Bell size={18} aria-hidden />Background notifications</h3>
      {reason ? (
        <p>{window.isSecureContext && isAppleMobile() && !isStandalone()
          ? "On iOS and iPadOS 16.4 or later, open the Home Screen app to turn on alerts. Updates still appear in this tab while you use it."
          : reason}</p>
      ) : enabled === null ? (
        unreachable ? (
          <>
            <p role="status">Couldn’t check your notification settings. Make sure your desktop is online.</p>
            <button className="mobile-primary" onClick={() => {
              setUnreachable(false);
              setRetry((count) => count + 1);
            }}>Try again</button>
          </>
        ) : <p role="status">Checking notification settings…</p>
      ) : (
        <>
          <p>
            {enabled && "Notifications are on. "}
            {alerts.some(([key]) => categories[key])
              ? "Keep Codemux running on your desktop to get alerts when this app is closed."
              : "Choose at least one type of alert to receive updates."}
          </p>
          <div className="mobile-notification-options">
            {alerts.map(([key, label]) => (
              <label key={key}>
                {label}
                <Switch
                  checked={categories[key]}
                  disabled={busy}
                  onCheckedChange={(checked) => void update("preferences", async () => {
                    const next = { ...categories, [key]: checked };
                    if (enabled) await updatePushCategories(next);
                    setCategories(next);
                  })}
                />
              </label>
            ))}
          </div>
          {enabled ? (
            <>
              <button
                className="mobile-primary"
                disabled={busy}
                onClick={() => void update("test", async () => {
                  await invoke("web_push_test");
                  setMessage("Test notification sent.");
                })}
              >
                {pending === "test" ? "Sending…" : "Send test notification"}
              </button>
              <button
                disabled={busy}
                onClick={() => void update("disable", async () => {
                  await disablePush();
                  setEnabled(false);
                  setMessage("Notifications turned off.");
                })}
              >
                {pending === "disable" ? "Turning off…" : "Turn off notifications"}
              </button>
            </>
          ) : (
            <button
              className="mobile-primary"
              disabled={busy}
              onClick={() => void update("enable", async () => {
                await enablePush(categories);
                setEnabled(true);
              })}
            >
              {pending === "enable" ? "Enabling…" : "Enable notifications"}
            </button>
          )}
        </>
      )}
      {message && <p role="status">{message}</p>}
    </section>
  );
}
