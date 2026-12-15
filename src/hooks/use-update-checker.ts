import { useState, useEffect, useRef, useCallback } from "react";
import { check, type Update } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import { listen } from "@tauri-apps/api/event";
import {
  getPackageFormat,
  webRemoteStatus,
  webRemotePublishUpdateAvailable,
  webRemoteRequestUpdate,
} from "@/tauri/commands";
import { onWebRemoteStateChanged } from "@/remote/web-remote-events";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useMobileLayout } from "./use-mobile-layout";
import type { WebRemoteStatus } from "@/tauri/types";
import { describeUpdateError } from "@/lib/update-release";

import { useUpdateStatusStore, type UpdateState } from "@/stores/update-status-store";

export type { UpdateState };

interface UpdateCheckerResult {
  state: UpdateState;
  updateVersion: string | null;
  downloadProgress: number;
  canAutoUpdate: boolean;
  packageFormat: string | null;
  errorMessage: string | null;
  startDownload: () => void;
  installAndRestart: () => void;
  retry: () => void;
  dismiss: () => void;
  dismissed: boolean;
  /** The paired browser has no native updater plugin. */
  isRemote: boolean;
  remoteClientsConnected: boolean;
  /** Unavailable when the desktop must be updated in person. */
  requestDesktopUpdate: (() => void) | null;
  updateRequested: boolean;
}

const CHECK_INTERVAL = 4 * 60 * 60 * 1000;
const INITIAL_DELAY = 5000;

/**
 * Global event a paired web client raises to ask the desktop to update +
 * restart. Must match `UPDATE_REQUESTED_EVENT` in
 * `src-tauri/src/web_remote/mod.rs`.
 */
const UPDATE_REQUESTED_EVENT = "web-remote-update-requested";

/**
 * Install formats whose updates the Tauri updater can download and apply
 * in place. Everything else (deb/rpm/pacman/unknown) belongs to a package
 * manager, so the app can only point at it or at the release page. Keep this in sync with `get_package_format` in
 * `src-tauri/src/commands/update.rs`.
 */
const AUTO_UPDATABLE_FORMATS = new Set(["appimage", "nsis"]);

export function canAutoUpdateFormat(format: string): boolean {
  return AUTO_UPDATABLE_FORMATS.has(format);
}

export function remoteClientsAttached(status: WebRemoteStatus | null): boolean {
  return !!status && status.enabled && (status.connected_sessions ?? 0) > 0;
}

export interface DesktopUpdateInfo {
  available: boolean;
  version: string | null;
}

export function desktopUpdateFromStatus(
  status: WebRemoteStatus | null,
): DesktopUpdateInfo {
  if (!status || !status.update_available) {
    return { available: false, version: null };
  }
  return { available: true, version: status.update_version ?? null };
}

export function updateAdvanceAction(
  state: UpdateState,
  hasUpdate: boolean,
  canAutoUpdate = true,
): "download" | "restart" | "none" {
  if (state === "ready") return "restart";
  if (state === "update-available" && hasUpdate && canAutoUpdate) {
    return "download";
  }
  return "none";
}

function updaterDisabledInDev(): boolean {
  return (
    import.meta.env.DEV &&
    (window as { __CODEMUX_MOCK_UPDATER__?: boolean })
      .__CODEMUX_MOCK_UPDATER__ !== true
  );
}

export function isVersionDismissed(
  dismissedVersion: string | null,
  currentVersion: string,
): boolean {
  return dismissedVersion !== null && dismissedVersion === currentVersion;
}

export function useUpdateChecker(): UpdateCheckerResult {
  const isRemote = isRemoteClient();
  const mobile = useMobileLayout();

  const [state, setState] = useState<UpdateState>("idle");
  const [updateVersion, setUpdateVersion] = useState<string | null>(null);
  const [downloadProgress, setDownloadProgress] = useState(0);
  const [packageFormat, setPackageFormat] = useState<string | null>(null);
  const canAutoUpdate = canAutoUpdateFormat(packageFormat ?? "");
  const [errorMessage, setErrorMessage] = useState<string | null>(null);
  const [dismissed, setDismissedState] = useState(false);
  const [remoteClientsConnected, setRemoteClientsConnected] = useState(false);
  const [updateRequested, setUpdateRequested] = useState(false);
  const [lastCheck, setLastCheck] = useState<{ at: number; ok: boolean } | null>(null);

  const updateRef = useRef<Update | null>(null);
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const timeoutRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stateRef = useRef(state);
  stateRef.current = state;
  const canAutoUpdateRef = useRef(canAutoUpdate);
  canAutoUpdateRef.current = canAutoUpdate;
  const failedStepRef = useRef<"download" | "restart">("download");
  const dismissedVersionRef = useRef<string | null>(null);
  // Last version published to the web-remote bridge, so a paired browser only
  // hears about each version once.
  const publishedVersionRef = useRef<string | null>(null);

  const doCheck = useCallback(async () => {
    if (
      stateRef.current === "downloading" ||
      stateRef.current === "ready" ||
      (stateRef.current === "error" && failedStepRef.current === "restart")
    ) {
      return;
    }
    try {
      setState("checking");
      const update = await check();
      if (update) {
        updateRef.current = update;
        setUpdateVersion(update.version);
        setDismissedState(
          isVersionDismissed(dismissedVersionRef.current, update.version),
        );
        setErrorMessage(null);
        setState("update-available");
      } else {
        setState("idle");
      }
      setLastCheck({ at: Date.now(), ok: true });
    } catch (e) {
      console.error("[update-checker] check failed:", e);
      setState("idle");
      setLastCheck({ at: Date.now(), ok: false });
    }
  }, []);

  useEffect(() => {
    if (updaterDisabledInDev()) return;
    if (isRemote) return;

    getPackageFormat()
      .then(setPackageFormat)
      .catch(() => setPackageFormat("other"));

    timeoutRef.current = setTimeout(() => {
      doCheck();
      intervalRef.current = setInterval(doCheck, CHECK_INTERVAL);
    }, INITIAL_DELAY);

    return () => {
      if (timeoutRef.current) clearTimeout(timeoutRef.current);
      if (intervalRef.current) clearInterval(intervalRef.current);
    };
  }, [doCheck, isRemote]);

  const startDownload = useCallback(async () => {
    const update = updateRef.current;
    if (!update || !canAutoUpdateRef.current) return;

    try {
      failedStepRef.current = "download";
      setErrorMessage(null);
      setDismissedState(false);
      setState("downloading");
      setDownloadProgress(0);

      let downloaded = 0;
      let contentLength = 0;

      await update.downloadAndInstall((event) => {
        switch (event.event) {
          case "Started":
            contentLength = event.data.contentLength ?? 0;
            break;
          case "Progress":
            downloaded += event.data.chunkLength;
            if (contentLength > 0) {
              setDownloadProgress(Math.min(100, Math.round((downloaded / contentLength) * 100)));
            }
            break;
          case "Finished":
            setDownloadProgress(100);
            break;
        }
      });

      setState("ready");
    } catch (e) {
      console.error("[update-checker] download failed:", e);
      setErrorMessage(describeUpdateError(e));
      setDismissedState(false);
      setState("error");
    }
  }, []);

  const installAndRestart = useCallback(async () => {
    try {
      await relaunch();
    } catch (e) {
      console.error("[update-checker] relaunch failed:", e);
      failedStepRef.current = "restart";
      setErrorMessage(describeUpdateError(e));
      setDismissedState(false);
      setState("error");
    }
  }, []);

  const retry = useCallback(() => {
    if (failedStepRef.current === "restart") void installAndRestart();
    else void startDownload();
  }, [startDownload, installAndRestart]);

  const dismiss = useCallback(() => {
    dismissedVersionRef.current = updateVersion;
    setDismissedState(true);
  }, [updateVersion]);

  // ── Desktop: publish availability to paired web clients ────────────
  //
  // Update state lives only in this hook. Push it to the web-remote server so a
  // paired browser (which has no updater plugin) can surface a "desktop update
  // available" prompt, and so late joiners see it via the `web_remote_status`
  // snapshot. Fires at most once per version; a no-op observable-side when no
  // web client is listening. Package-manager installs are never announced:
  // the browser's only action is "update & restart desktop", which those
  // installs cannot do.
  useEffect(() => {
    if (isRemote || !updateVersion || !canAutoUpdate) return;
    if (publishedVersionRef.current === updateVersion) return;
    publishedVersionRef.current = updateVersion;
    webRemotePublishUpdateAvailable(true, updateVersion).catch(() => {});
  }, [isRemote, updateVersion, canAutoUpdate]);

  useEffect(() => {
    if (isRemote || !updateVersion) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const apply = (status: WebRemoteStatus | null) => {
      if (!cancelled) setRemoteClientsConnected(remoteClientsAttached(status));
    };

    webRemoteStatus().then(apply).catch(() => {});
    onWebRemoteStateChanged(apply)
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [isRemote, updateVersion]);

  useEffect(() => {
    if (isRemote) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    listen(UPDATE_REQUESTED_EVENT, () => {
      const action = updateAdvanceAction(
        stateRef.current,
        updateRef.current !== null,
        canAutoUpdateRef.current,
      );
      if (action === "none") return;
      setDismissedState(false);
      if (action === "download") startDownload();
      else installAndRestart();
    })
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [isRemote, startDownload, installAndRestart]);

  // ── Web: learn about desktop updates from the server status ────────
  //
  // Phones can display announcements, but the paired command policy does
  // not grant desktop administration (querying server status or restarting).
  useEffect(() => {
    if (!isRemote) return;
    let cancelled = false;
    let unlisten: (() => void) | null = null;

    const apply = (status: WebRemoteStatus | null) => {
      if (cancelled) return;
      const { available, version } = desktopUpdateFromStatus(status);
      if (available) {
        setUpdateVersion(version);
        setState("update-available");
      } else {
        setUpdateVersion(null);
        setState("idle");
        setUpdateRequested(false);
      }
    };

    if (!mobile) webRemoteStatus().then(apply).catch(() => {});
    onWebRemoteStateChanged(apply)
      .then((fn) => {
        if (cancelled) fn();
        else unlisten = fn;
      })
      .catch(() => {});

    return () => {
      cancelled = true;
      if (unlisten) unlisten();
    };
  }, [isRemote, mobile]);

  const requestUpdate = useCallback(() => {
    setUpdateRequested(true);
    webRemoteRequestUpdate().catch((e) => {
      console.error("[update-checker] request desktop update failed:", e);
      setUpdateRequested(false);
    });
  }, []);
  const requestDesktopUpdate = isRemote && mobile ? null : requestUpdate;

  const publishUpdateStatus = useUpdateStatusStore((s) => s.publish);
  useEffect(() => {
    publishUpdateStatus({
      state,
      updateVersion,
      downloadProgress,
      isRemote,
      canAutoUpdate,
      packageFormat,
      errorMessage,
      startDownload,
      installAndRestart,
      retry,
      requestDesktopUpdate,
      checkNow: isRemote ? null : doCheck,
      lastCheck,
    });
  }, [
    publishUpdateStatus,
    state,
    updateVersion,
    downloadProgress,
    isRemote,
    canAutoUpdate,
    packageFormat,
    errorMessage,
    startDownload,
    installAndRestart,
    retry,
    requestDesktopUpdate,
    doCheck,
    lastCheck,
  ]);

  return {
    state,
    updateVersion,
    downloadProgress,
    canAutoUpdate,
    packageFormat,
    errorMessage,
    startDownload,
    installAndRestart,
    retry,
    dismiss,
    dismissed,
    isRemote,
    remoteClientsConnected,
    requestDesktopUpdate,
    updateRequested,
  };
}
