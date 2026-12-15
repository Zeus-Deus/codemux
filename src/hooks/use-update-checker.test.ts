import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { renderHook, waitFor, cleanup, act } from "@testing-library/react";
import { mockMobileLayout } from "@/components/mobile/test-layout";
import type { WebRemoteStatus } from "@/tauri/types";

// The hook module imports Tauri plugins + web-remote helpers at the top level.
// Stub them so the pure helpers under test can be imported without a Tauri
// runtime present.
vi.mock("@tauri-apps/plugin-updater", () => ({ check: vi.fn() }));
vi.mock("@tauri-apps/plugin-process", () => ({ relaunch: vi.fn() }));
vi.mock("@tauri-apps/api/event", () => ({ listen: vi.fn() }));
vi.mock("@/tauri/commands", () => ({
  getPackageFormat: vi.fn(),
  webRemoteStatus: vi.fn(),
  webRemotePublishUpdateAvailable: vi.fn(),
  webRemoteRequestUpdate: vi.fn(),
}));
vi.mock("@/remote/web-remote-events", () => ({ onWebRemoteStateChanged: vi.fn() }));

import {
  canAutoUpdateFormat,
  isVersionDismissed,
  remoteClientsAttached,
  desktopUpdateFromStatus,
  updateAdvanceAction,
  useUpdateChecker,
} from "./use-update-checker";
import {
  getPackageFormat,
  webRemoteStatus,
  webRemoteRequestUpdate,
  webRemotePublishUpdateAvailable,
} from "@/tauri/commands";
import { onWebRemoteStateChanged } from "@/remote/web-remote-events";
import { listen } from "@tauri-apps/api/event";
import { check } from "@tauri-apps/plugin-updater";
import { relaunch } from "@tauri-apps/plugin-process";
import {
  useUpdateStatusStore,
  __resetUpdateStatusStoreForTests,
} from "@/stores/update-status-store";

/** Build a full `WebRemoteStatus` for the defer/availability decision tests. */
function status(overrides: Partial<WebRemoteStatus>): WebRemoteStatus {
  return {
    enabled: true,
    running: true,
    port: 4377,
    require_approval: false,
    active_connections: 0,
    connected_sessions: 0,
    sessions: [],
    update_available: false,
    update_version: null,
    ...overrides,
  };
}

describe("canAutoUpdateFormat", () => {
  // Regression guard: `get_package_format()` used to return "other" on
  // Windows, so every Windows user was downgraded to a manual
  // download-and-reinstall flow despite the NSIS updater supporting in-app
  // updates.
  it.each([
    ["appimage", true],
    ["nsis", true],
    ["other", false],
    ["deb", false],
    ["rpm", false],
    ["", false],
    ["snap", false],
  ])("%j → %s", (format, expected) => {
    expect(canAutoUpdateFormat(format)).toBe(expected);
  });
});

describe("isVersionDismissed", () => {
  // The dismissed version is held in an in-memory ref that starts as null on
  // every launch, so a fresh launch always shows the toast again; a newer
  // version published while running must reappear too.
  it("hides only the version dismissed this session", () => {
    expect(isVersionDismissed(null, "0.5.1")).toBe(false);
    expect(isVersionDismissed("0.5.1", "0.5.1")).toBe(true);
    expect(isVersionDismissed("0.5.0", "0.5.1")).toBe(false);
  });
});

describe("remoteClientsAttached (desktop defer decision)", () => {
  it("is true only while the server is enabled and a device is connected", () => {
    expect(remoteClientsAttached(null)).toBe(false);
    // Nothing to defer for when nobody is connected.
    expect(remoteClientsAttached(status({ connected_sessions: 0 }))).toBe(false);
    expect(remoteClientsAttached(status({ connected_sessions: 1 }))).toBe(true);
    expect(remoteClientsAttached(status({ connected_sessions: 3 }))).toBe(true);
    // A stale count while the server is disabled must never trip the hint.
    expect(
      remoteClientsAttached(status({ enabled: false, connected_sessions: 2 })),
    ).toBe(false);
  });
});

describe("desktopUpdateFromStatus (web client availability)", () => {
  it("mirrors the desktop's published availability and version", () => {
    expect(desktopUpdateFromStatus(null)).toEqual({ available: false, version: null });
    expect(desktopUpdateFromStatus(status({ update_available: false }))).toEqual({
      available: false,
      version: null,
    });
    expect(
      desktopUpdateFromStatus(status({ update_available: true, update_version: "1.4.0" })),
    ).toEqual({ available: true, version: "1.4.0" });
    // Availability can be true before the version string is filled in.
    expect(
      desktopUpdateFromStatus(status({ update_available: true, update_version: null })),
    ).toEqual({ available: true, version: null });
  });
});

describe("updateAdvanceAction (desktop handling of a web request)", () => {
  it("restarts when an update is already downloaded and ready", () => {
    expect(updateAdvanceAction("ready", true)).toBe("restart");
    // Ready state means the install already happened — restart even if the
    // in-memory Update handle was cleared.
    expect(updateAdvanceAction("ready", false)).toBe("restart");
  });

  it("downloads only a real, in-hand update on a replaceable install", () => {
    expect(updateAdvanceAction("update-available", true)).toBe("download");
    // A pacman/deb/rpm install cannot be replaced in place, so a browser's
    // "update & restart desktop" request must not start a doomed download.
    expect(updateAdvanceAction("update-available", true, false)).toBe("none");
    expect(updateAdvanceAction("update-available", false)).toBe("none");
    expect(updateAdvanceAction("idle", true)).toBe("none");
    expect(updateAdvanceAction("checking", true)).toBe("none");
    expect(updateAdvanceAction("downloading", true)).toBe("none");
  });
});

describe("useUpdateChecker → update status store mirror", () => {
  beforeEach(() => {
    __resetUpdateStatusStoreForTests();
    vi.mocked(webRemoteStatus).mockResolvedValue(
      status({ update_available: true, update_version: "9.9.9" }),
    );
    vi.mocked(onWebRemoteStateChanged).mockResolvedValue(() => {});
    vi.mocked(webRemoteRequestUpdate).mockResolvedValue(undefined);
    vi.mocked(listen).mockResolvedValue(() => {});
  });

  afterEach(() => {
    cleanup();
    delete (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__;
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  it("uses live update announcements without desktop administration on a phone", () => {
    mockMobileLayout();
    vi.stubGlobal("__CODEMUX_REMOTE__", true);
    const { result } = renderHook(() => useUpdateChecker());
    expect(webRemoteStatus).not.toHaveBeenCalled();
    const [announce] = vi.mocked(onWebRemoteStateChanged).mock.calls[0];
    act(() => announce(status({ update_available: true, update_version: "9.9.9" })));
    expect(result.current.state).toBe("update-available");
    expect(result.current.requestDesktopUpdate).toBeNull();
    expect(useUpdateStatusStore.getState().requestDesktopUpdate).toBeNull();
    expect(webRemoteRequestUpdate).not.toHaveBeenCalled();
  });

  it("publishes the remote branch so a reader can act on a web client", async () => {
    // Without `isRemote` + `requestDesktopUpdate` in the mirror, the app-menu
    // footer would call `startDownload`, which is a no-op in a browser (there
    // is no updater plugin) — a dead "Update available" button.
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    renderHook(() => useUpdateChecker());

    await waitFor(() => {
      const s = useUpdateStatusStore.getState();
      expect(s.published).toBe(true);
      expect(s.state).toBe("update-available");
      expect(s.isRemote).toBe(true);
    });

    useUpdateStatusStore.getState().requestDesktopUpdate!();
    expect(webRemoteRequestUpdate).toHaveBeenCalledTimes(1);
  });

  it("publishes the desktop branch untouched", async () => {
    renderHook(() => useUpdateChecker());

    await waitFor(() => {
      const s = useUpdateStatusStore.getState();
      expect(s.published).toBe(true);
      expect(s.isRemote).toBe(false);
      expect(s.startDownload).toBeTypeOf("function");
    });
  });
});

describe("useUpdateChecker → desktop download failures", () => {
  type Win = { __CODEMUX_MOCK_UPDATER__?: boolean };
  const downloadAndInstall = vi.fn();

  beforeEach(() => {
    __resetUpdateStatusStoreForTests();
    vi.useFakeTimers();
    // Vitest runs with DEV set, where the native check is off unless the
    // browser mock opts in; the same switch drives it here.
    (window as Win).__CODEMUX_MOCK_UPDATER__ = true;
    vi.mocked(check).mockResolvedValue({
      version: "2.0.0",
      downloadAndInstall,
    } as unknown as Awaited<ReturnType<typeof check>>);
    vi.mocked(listen).mockResolvedValue(() => {});
    vi.mocked(webRemoteStatus).mockResolvedValue(status({}));
    vi.mocked(onWebRemoteStateChanged).mockResolvedValue(() => {});
    vi.mocked(webRemotePublishUpdateAvailable).mockResolvedValue(undefined);
  });

  afterEach(() => {
    cleanup();
    vi.useRealTimers();
    delete (window as Win).__CODEMUX_MOCK_UPDATER__;
    vi.clearAllMocks();
    downloadAndInstall.mockReset();
  });

  async function mountWithUpdate(format: string) {
    vi.mocked(getPackageFormat).mockResolvedValue(format);
    renderHook(() => useUpdateChecker());
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
    });
    expect(useUpdateStatusStore.getState().state).toBe("update-available");
  }

  it("keeps the failure reason and retries the download", async () => {
    downloadAndInstall
      .mockRejectedValueOnce("Download request failed with status: 404 Not Found")
      .mockResolvedValueOnce(undefined);
    await mountWithUpdate("appimage");

    await act(async () => {
      useUpdateStatusStore.getState().startDownload!();
    });
    let s = useUpdateStatusStore.getState();
    expect(s.state).toBe("error");
    expect(s.errorMessage).toBe(
      "Download request failed with status: 404 Not Found",
    );

    await act(async () => {
      useUpdateStatusStore.getState().retry!();
    });
    s = useUpdateStatusStore.getState();
    expect(downloadAndInstall).toHaveBeenCalledTimes(2);
    expect(s.state).toBe("ready");
    expect(s.errorMessage).toBeNull();
  });

  it("retries the restart, not the download, when relaunch failed", async () => {
    downloadAndInstall.mockResolvedValue(undefined);
    vi.mocked(relaunch).mockRejectedValueOnce(new Error("spawn failed"));
    await mountWithUpdate("appimage");

    await act(async () => {
      useUpdateStatusStore.getState().startDownload!();
    });
    await act(async () => {
      useUpdateStatusStore.getState().installAndRestart!();
    });
    expect(useUpdateStatusStore.getState().errorMessage).toBe("spawn failed");

    // Installed updates still need only a restart after the next poll.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(4 * 60 * 60 * 1000);
    });
    expect(check).toHaveBeenCalledTimes(1);
    expect(downloadAndInstall).toHaveBeenCalledTimes(1);
    expect(useUpdateStatusStore.getState().state).toBe("error");
    expect(useUpdateStatusStore.getState().errorMessage).toBe("spawn failed");

    await act(async () => {
      useUpdateStatusStore.getState().retry!();
    });
    expect(relaunch).toHaveBeenCalledTimes(2);
    expect(downloadAndInstall).toHaveBeenCalledTimes(1);
  });

  it("never downloads or announces to browsers on a pacman install", async () => {
    await mountWithUpdate("pacman");
    const s = useUpdateStatusStore.getState();
    expect(s.canAutoUpdate).toBe(false);
    expect(s.packageFormat).toBe("pacman");

    await act(async () => {
      s.startDownload!();
    });
    expect(downloadAndInstall).not.toHaveBeenCalled();
    expect(useUpdateStatusStore.getState().state).toBe("update-available");
    expect(webRemotePublishUpdateAvailable).not.toHaveBeenCalled();
  });

  it("announces auto-updatable installs to paired browsers", async () => {
    await mountWithUpdate("appimage");
    expect(webRemotePublishUpdateAvailable).toHaveBeenCalledWith(true, "2.0.0");
  });
});
