/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { StrictMode } from "react";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import type {
  WebRemoteEndpoint,
  WebRemoteSessionView,
  WebRemoteStatus,
} from "@/tauri/types";

// ── Mocks ────────────────────────────────────────────────────────────

vi.mock("@/lib/clipboard", async (importOriginal) => ({
  ...await importOriginal<typeof import("@/lib/clipboard")>(),
  copyToClipboard: vi.fn(),
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    failure: vi.fn(),
    info: vi.fn(),
    warning: vi.fn(),
  },
}));

// QR generation is async + environment-sensitive; stub it to a fixed SVG so
// the component test is deterministic.
vi.mock("./use-qr-svg", () => ({
  useQrSvg: (text: string | null) =>
    text ? "<svg aria-label='qr'></svg>" : null,
}));

const events = vi.hoisted(() => ({
  cb: null as null | ((s: WebRemoteStatus) => void),
}));
vi.mock("@/remote/web-remote-events", () => ({
  WEB_REMOTE_STATE_CHANGED_EVENT: "web-remote-state-changed",
  onWebRemoteStateChanged: vi.fn((cb: (s: WebRemoteStatus) => void) => {
    events.cb = cb;
    return Promise.resolve(() => {});
  }),
}));

const cmds = vi.hoisted(() => ({
  webRemoteStatus: vi.fn(),
  webRemoteEnable: vi.fn(),
  webRemoteDisable: vi.fn(),
  webRemoteSetConfig: vi.fn(),
  webRemoteCreatePairing: vi.fn(),
  webRemoteListEndpoints: vi.fn(),
  webRemoteListBlockedRelayBrowsers: vi.fn(),
  webRemoteRestoreRelayBrowser: vi.fn(),
  webRemoteListSessions: vi.fn(),
  webRemoteRevokeSession: vi.fn(),
  webRemoteApproveSession: vi.fn(),
  webRemoteRejectSession: vi.fn(),
  webRemoteRegistrationStatus: vi.fn(),
  webRemoteRetry: vi.fn(),
}));
vi.mock("@/tauri/commands", () => cmds);

const opener = vi.hoisted(() => ({ openUrl: vi.fn(() => Promise.resolve()) }));
vi.mock("@tauri-apps/plugin-opener", () => opener);

import { toast } from "@/lib/toast";
import { COPY_FAILED_MESSAGE, copyToClipboard } from "@/lib/clipboard";
import { CopyButton, RemoteAccessSection } from "./remote-access-section";

// ── Fixtures ─────────────────────────────────────────────────────────

function sess(p: Partial<WebRemoteSessionView>): WebRemoteSessionView {
  return {
    id: "s",
    name: null,
    user_agent: null,
    created_at: "2026-07-04T00:00:00Z",
    last_seen_at: null,
    approved: true,
    connected: false,
    ...p,
  };
}

function endpoints(): WebRemoteEndpoint[] {
  return [
    {
      kind: "loopback",
      group: "this_device",
      host: "127.0.0.1",
      port: 4377,
      url: "http://127.0.0.1:4377",
      secure: true,
      recommended: false,
      label: "loopback",
    },
    {
      kind: "lan",
      group: "local_network",
      host: "192.168.1.42",
      port: 4377,
      url: "http://192.168.1.42:4377",
      secure: false,
      recommended: true,
      label: "lan",
    },
  ];
}

/** A richer set spanning every group — including a collapsed "other" — to
 *  exercise the grouped "Reachable at" rendering. */
function groupedEndpoints(): WebRemoteEndpoint[] {
  return [
    {
      kind: "loopback",
      group: "this_device",
      host: "127.0.0.1",
      port: 4377,
      url: "http://127.0.0.1:4377",
      secure: true,
      recommended: false,
      label: "",
    },
    {
      kind: "lan",
      group: "local_network",
      host: "192.168.68.58",
      port: 4377,
      url: "http://192.168.68.58:4377",
      secure: false,
      recommended: false,
      label: "",
    },
    {
      kind: "magicdns",
      group: "tailscale",
      host: "mac-studio.tail9c2f.ts.net",
      port: 4377,
      url: "https://mac-studio.tail9c2f.ts.net:4377",
      secure: true,
      recommended: true,
      label: "",
    },
    {
      kind: "lan",
      group: "other",
      host: "fd7a:115c:a1e0::42",
      port: 4377,
      url: "http://[fd7a:115c:a1e0::42]:4377",
      secure: false,
      recommended: false,
      label: "",
    },
  ];
}

function status(p: Partial<WebRemoteStatus>): WebRemoteStatus {
  const sessions = p.sessions ?? [];
  return {
    enabled: false,
    running: false,
    port: 4377,
    require_approval: true,
    active_connections: 0,
    connected_sessions: sessions.filter((s) => s.connected).length,
    sessions,
    ...p,
  };
}

const enabledStatus = () =>
  status({
    enabled: true,
    running: true,
    sessions: [
      sess({ id: "macbook", name: "MacBook Air", approved: true, connected: true }),
      sess({ id: "pending1", name: "workstation", approved: false }),
    ],
  });

afterEach(() => {
  cleanup();
  events.cb = null;
});

beforeEach(() => {
  for (const fn of Object.values(cmds)) (fn as ReturnType<typeof vi.fn>).mockReset();
  vi.mocked(toast.success).mockReset();
  vi.mocked(toast.error).mockReset();
  vi.mocked(toast.failure).mockReset();
  vi.mocked(toast.info).mockReset();
  cmds.webRemoteStatus.mockResolvedValue(status({}));
  cmds.webRemoteListEndpoints.mockResolvedValue(endpoints());
  cmds.webRemoteListBlockedRelayBrowsers.mockResolvedValue([]);
  cmds.webRemoteRestoreRelayBrowser.mockResolvedValue(enabledStatus());
  cmds.webRemoteEnable.mockResolvedValue(enabledStatus());
  cmds.webRemoteDisable.mockResolvedValue(status({}));
  cmds.webRemoteApproveSession.mockResolvedValue(enabledStatus());
  cmds.webRemoteRevokeSession.mockResolvedValue(enabledStatus());
  cmds.webRemoteRejectSession.mockResolvedValue(enabledStatus());
  cmds.webRemoteSetConfig.mockResolvedValue(enabledStatus());
  cmds.webRemoteRegistrationStatus.mockResolvedValue({ registered: false });
  cmds.webRemoteCreatePairing.mockResolvedValue({
    url_path: "/#pair=tok",
    token: "tok",
    expires_at: new Date(Date.now() + 600_000).toISOString(),
  });
});

// ── Tests ────────────────────────────────────────────────────────────

describe("CopyButton", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.mocked(copyToClipboard).mockReset().mockResolvedValue(true);
  });

  afterEach(() => {
    cleanup();
    vi.clearAllTimers();
    vi.useRealTimers();
  });

  function renderCopyButton() {
    const view = render(
      <StrictMode>
        <CopyButton text="mock setup command" label="Copy setup command" />
      </StrictMode>,
    );
    return {
      ...view,
      button: screen.getByRole("button", { name: "Copy setup command" }),
    };
  }

  it("clears the reset timer when unmounted after a successful copy", async () => {
    const { button, unmount } = renderCopyButton();
    await act(async () => { fireEvent.click(button); });
    expect(button.querySelector(".lucide-check")).toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(1);

    unmount();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("still toasts success without scheduling a timer if clipboard resolves after unmount", async () => {
    let resolveCopy!: (ok: boolean) => void;
    vi.mocked(copyToClipboard).mockReturnValue(new Promise<boolean>((resolve) => {
      resolveCopy = resolve;
    }));
    const { button, unmount } = renderCopyButton();
    fireEvent.click(button);
    expect(copyToClipboard).toHaveBeenCalledWith("mock setup command");
    expect(toast.success).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);

    unmount();
    await act(async () => { resolveCopy(true); });
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Copied to clipboard");
    expect(toast.error).not.toHaveBeenCalled();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("does not let a repeated copy reset a later success period early", async () => {
    const { button } = renderCopyButton();
    await act(async () => { fireEvent.click(button); });
    act(() => { vi.advanceTimersByTime(1000); });
    await act(async () => { fireEvent.click(button); });
    act(() => { vi.advanceTimersByTime(400); });
    expect(button.querySelector(".lucide-check")).not.toBeInTheDocument();

    act(() => { vi.advanceTimersByTime(600); });
    await act(async () => { fireEvent.click(button); });
    act(() => { vi.advanceTimersByTime(500); });
    expect(button.querySelector(".lucide-check")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(900); });
    expect(button.querySelector(".lucide-check")).not.toBeInTheDocument();
    expect(toast.success).toHaveBeenCalledTimes(3);
  });

  it("shows successful copy feedback for 1400ms", async () => {
    const { button } = renderCopyButton();
    await act(async () => { fireEvent.click(button); });
    expect(copyToClipboard).toHaveBeenCalledExactlyOnceWith("mock setup command");
    expect(toast.success).toHaveBeenCalledExactlyOnceWith("Copied to clipboard");
    expect(toast.error).not.toHaveBeenCalled();
    act(() => { vi.advanceTimersByTime(1399); });
    expect(button.querySelector(".lucide-check")).toBeInTheDocument();
    act(() => { vi.advanceTimersByTime(1); });
    expect(button.querySelector(".lucide-check")).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });

  it("reports a failed copy without showing success or scheduling a reset", async () => {
    vi.mocked(copyToClipboard).mockResolvedValue(false);
    const { button } = renderCopyButton();
    await act(async () => { fireEvent.click(button); });
    expect(toast.error).toHaveBeenCalledExactlyOnceWith(COPY_FAILED_MESSAGE);
    expect(toast.success).not.toHaveBeenCalled();
    expect(button.querySelector(".lucide-check")).not.toBeInTheDocument();
    expect(vi.getTimerCount()).toBe(0);
  });
});

describe("RemoteAccessSection — disabled", () => {
  it("shows the header, an unchecked master toggle, and the exposure warning; hides the ways in and devices", async () => {
    render(<RemoteAccessSection />);
    await waitFor(() => expect(cmds.webRemoteStatus).toHaveBeenCalled());

    expect(screen.getByRole("heading", { name: /^Remote Access$/i })).toBeInTheDocument();
    const toggle = screen.getByRole("switch", { name: /toggle remote access/i });
    expect(toggle).toHaveAttribute("data-state", "unchecked");
    // A legacy config with no scope now previews the loopback listener.
    expect(screen.getByText(/this device only \(127\.0\.0\.1\)/i)).toBeInTheDocument();

    // Collapsed while off.
    expect(screen.queryByText(/Ways to connect/i)).toBeNull();
    expect(screen.queryByText(/^Devices$/)).toBeNull();
  });

  it("previews that a fresh setup opens nothing by itself", async () => {
    cmds.webRemoteStatus.mockResolvedValue(status({ lan_enabled: false }));
    render(<RemoteAccessSection />);
    expect(
      await screen.findByText(/doesn't open anything by itself/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/every network interface/i)).toBeNull();
  });

  it("enabling calls webRemoteEnable", async () => {
    const user = userEvent.setup();
    render(<RemoteAccessSection />);
    await waitFor(() => expect(cmds.webRemoteStatus).toHaveBeenCalled());

    await user.click(screen.getByRole("switch", { name: /toggle remote access/i }));
    await waitFor(() => expect(cmds.webRemoteEnable).toHaveBeenCalledTimes(1));
  });
});

describe("RemoteAccessSection — enabled", () => {
  beforeEach(() => {
    cmds.webRemoteStatus.mockResolvedValue(enabledStatus());
  });

  it("renders endpoints grouped under labelled headers with Secure vs Limited hints", async () => {
    render(<RemoteAccessSection />);
    await waitFor(() =>
      expect(screen.getByText("http://127.0.0.1:4377")).toBeInTheDocument(),
    );
    // The primary address is shown in the card and again in the full list.
    expect(screen.getAllByText("http://192.168.1.42:4377").length).toBe(2);
    expect(screen.getByText("Secure")).toBeInTheDocument();
    expect(screen.getByText("Limited")).toBeInTheDocument();
    // Grouped headers + the recommended chip on the primary LAN endpoint
    // (the relay card carries its own "Recommended" badge too).
    expect(screen.getByText("This device")).toBeInTheDocument();
    expect(screen.getByText("Local network")).toBeInTheDocument();
    expect(screen.getAllByText("Recommended").length).toBe(2);
    // The insecure hint spells out the clipboard/notifications degradation.
    expect(
      screen.getByText(/browser clipboard and notifications are disabled/i),
    ).toBeInTheDocument();
  });

  it("shows the Tailscale group and hides 'other' addresses behind a disclosure", async () => {
    cmds.webRemoteListEndpoints.mockResolvedValue(groupedEndpoints());
    render(<RemoteAccessSection />);
    // The recommended MagicDNS address is the card's primary address and
    // also appears in the full list.
    await waitFor(() =>
      expect(
        screen.getAllByText("https://mac-studio.tail9c2f.ts.net:4377").length,
      ).toBe(2),
    );
    // Tailscale section header + its explanation are visible.
    expect(screen.getByText("Tailscale")).toBeInTheDocument();
    expect(screen.getByText(/set up Tailscale's HTTPS serve/i)).toBeInTheDocument();
    // The "other" IPv6 address lives inside a collapsed disclosure — its
    // details element is present but closed by default.
    const otherSummary = screen.getByText(/Other addresses/i);
    const details = otherSummary.closest("details");
    expect(details).not.toBeNull();
    expect(details).not.toHaveAttribute("open");
  });

  it("renders the pending-approval row and approves it", async () => {
    const user = userEvent.setup();
    render(<RemoteAccessSection />);
    await waitFor(() => expect(screen.getByText(/Waiting for approval/i)).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /approve/i }));
    await waitFor(() =>
      expect(cmds.webRemoteApproveSession).toHaveBeenCalledWith("pending1"),
    );
  });

  it("moves a blocked relay browser to pending and keeps other approvals", async () => {
    const user = userEvent.setup();
    const browser = { id: "blocked", name: "Relay browser 7C91AB23" };
    const ready = { ...enabledStatus(), account_signed_in: true };
    cmds.webRemoteStatus.mockResolvedValue(ready);
    cmds.webRemoteListBlockedRelayBrowsers
      .mockResolvedValueOnce([browser])
      .mockResolvedValue([]);
    cmds.webRemoteRestoreRelayBrowser.mockResolvedValue({
      ...ready,
      sessions: [...ready.sessions, sess({ ...browser, approved: false, source: "account" })],
    });

    render(<RemoteAccessSection />);
    await user.click(await screen.findByRole("button", { name: "Move to pending" }));
    expect(cmds.webRemoteRestoreRelayBrowser).toHaveBeenCalledWith(browser.id);
    expect(cmds.webRemoteApproveSession).not.toHaveBeenCalled();
    await waitFor(() => expect(screen.queryByText("Blocked relay browsers")).not.toBeInTheDocument());
    expect(screen.getByText(browser.name)).toBeInTheDocument();
    expect(screen.getAllByRole("button", { name: "Approve" })).toHaveLength(2);
    expect(screen.getByText("MacBook Air")).toBeInTheDocument();
  });

  it("rejects a pending device", async () => {
    const user = userEvent.setup();
    render(<RemoteAccessSection />);
    await waitFor(() => expect(screen.getByRole("button", { name: /reject/i })).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /reject/i }));
    await waitFor(() =>
      expect(cmds.webRemoteRejectSession).toHaveBeenCalledWith("pending1"),
    );
  });

  it("revokes a paired device", async () => {
    const user = userEvent.setup();
    render(<RemoteAccessSection />);
    await waitFor(() => expect(screen.getByText("MacBook Air")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /^revoke$/i }));
    await waitFor(() =>
      expect(cmds.webRemoteRevokeSession).toHaveBeenCalledWith("macbook"),
    );
  });

  it("creates a pairing link and shows the QR + link", async () => {
    const user = userEvent.setup();
    render(<RemoteAccessSection />);
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /create pairing link/i })).toBeInTheDocument(),
    );

    await user.click(screen.getByRole("button", { name: /create pairing link/i }));
    await waitFor(() => expect(cmds.webRemoteCreatePairing).toHaveBeenCalled());
    // Full pair URL composed against the primary (non-loopback) endpoint.
    await waitFor(() =>
      expect(screen.getByText("http://192.168.1.42:4377/#pair=tok")).toBeInTheDocument(),
    );
    expect(screen.getByLabelText(/pairing QR code/i)).toBeInTheDocument();
    expect(screen.getByText(/network observers can read this pairing secret/i)).toBeInTheDocument();
  });

  it("keeps relay descriptors out of a loopback-only pairing link", async () => {
    const user = userEvent.setup();
    cmds.webRemoteListEndpoints.mockResolvedValue([
      endpoints()[0],
      {
        kind: "iroh",
        group: "from_anywhere",
        host: "node-id",
        port: 0,
        url: "iroh://node-id",
        secure: true,
        recommended: false,
        label: "Relay",
      },
    ]);
    render(<RemoteAccessSection />);
    expect(
      await screen.findByText(/create a one-time link to open on this device or through a local tunnel/i),
    ).toBeInTheDocument();
    const reachable = screen.getByText("Reachable at (1)").closest("details")!;
    expect(within(reachable).queryByText("iroh://node-id")).toBeNull();
    await user.click(await screen.findByRole("button", { name: /create pairing link/i }));

    expect(await screen.findByText("http://127.0.0.1:4377/#pair=tok")).toBeInTheDocument();
    expect(screen.getByText("Open this link here")).toBeInTheDocument();
    expect(screen.getByText(/another device cannot scan it directly/i)).toBeInTheDocument();
    expect(screen.queryByLabelText(/pairing QR code/i)).toBeNull();
    expect(screen.queryByText("iroh://node-id/#pair=tok")).toBeNull();
  });

  it("defaults the access scope to This device only and switches to Tailscale only", async () => {
    const user = userEvent.setup();
    cmds.webRemoteSetConfig.mockResolvedValueOnce(
      status({
        enabled: true,
        running: true,
        bind_scope: "tailscale",
        sessions: [sess({ id: "macbook", name: "MacBook Air", approved: true })],
      }),
    );
    render(<RemoteAccessSection />);

    const loopbackBtn = await screen.findByRole("radio", { name: /this device only/i });
    await waitFor(() => expect(loopbackBtn).toHaveAttribute("aria-checked", "true"));

    await user.click(screen.getByRole("radio", { name: /tailscale only/i }));
    await waitFor(() =>
      expect(cmds.webRemoteSetConfig).toHaveBeenCalledWith({ bindScope: "tailscale" }),
    );
    // The returned status flips the active option.
    await waitFor(() =>
      expect(screen.getByRole("radio", { name: /tailscale only/i })).toHaveAttribute(
        "aria-checked",
        "true",
      ),
    );
  });

  it("requires confirmation before exposing plain HTTP on all networks", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(enabledStatus());
    cmds.webRemoteSetConfig.mockResolvedValueOnce(status({
      enabled: true,
      running: true,
      bind_scope: "all",
    }));
    render(<RemoteAccessSection />);

    await user.click(await screen.findByRole("radio", { name: /all networks/i }));
    const dialog = screen.getByRole("alertdialog");
    expect(within(dialog).getByText(/session credentials/i)).toBeInTheDocument();
    expect(cmds.webRemoteSetConfig).not.toHaveBeenCalled();

    await user.click(within(dialog).getByRole("button", { name: /expose on all networks/i }));
    await waitFor(() =>
      expect(cmds.webRemoteSetConfig).toHaveBeenCalledWith({ bindScope: "all" }),
    );
  });

  it("asks before revoking every browser", async () => {
    const user = userEvent.setup();
    cmds.webRemoteRevokeSession.mockResolvedValue(status({ enabled: true, running: true }));
    render(<RemoteAccessSection />);
    await waitFor(() => expect(screen.getByText("MacBook Air")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /^revoke all$/i }));
    expect(await screen.findByText(/Revoke 1 browser\?/)).toBeInTheDocument();
    expect(cmds.webRemoteRevokeSession).not.toHaveBeenCalled();

    await user.click(within(screen.getByRole("alertdialog")).getByRole("button", { name: /^revoke all$/i }));
    await waitFor(() =>
      expect(cmds.webRemoteRevokeSession).toHaveBeenCalledWith("macbook"),
    );
  });

  it("leaves every browser alone when Revoke all is cancelled", async () => {
    const user = userEvent.setup();
    render(<RemoteAccessSection />);
    await waitFor(() => expect(screen.getByText("MacBook Air")).toBeInTheDocument());

    await user.click(screen.getByRole("button", { name: /^revoke all$/i }));
    await user.click(
      within(await screen.findByRole("alertdialog")).getByRole("button", { name: /cancel/i }),
    );
    await waitFor(() => expect(screen.queryByRole("alertdialog")).toBeNull());
    expect(cmds.webRemoteRevokeSession).not.toHaveBeenCalled();
  });

  // The "wants to connect" question is asked app-wide by
  // useRemotePairingRequests; this section only lists the request.
  it("lists a new pending device arriving over the live event without a second toast", async () => {
    render(<RemoteAccessSection />);
    await waitFor(() => expect(events.cb).not.toBeNull());
    // One pending device already ("Waiting for approval" with count 1).
    await waitFor(() => expect(screen.getByText(/Waiting for approval/i)).toBeInTheDocument());

    act(() => {
      events.cb?.(
        status({
          enabled: true,
          running: true,
          sessions: [
            sess({ id: "macbook", name: "MacBook Air", approved: true, connected: true }),
            sess({ id: "pending1", name: "workstation", approved: false }),
            sess({ id: "pending2", name: "iPad", approved: false }),
          ],
        }),
      );
    });

    expect(await screen.findByText("iPad")).toBeInTheDocument();
    expect(toast.info).not.toHaveBeenCalled();
  });
});

describe("RemoteAccessSection — account access", () => {
  const accountStatus = (p: Partial<WebRemoteStatus> = {}) =>
    status({
      enabled: true,
      running: true,
      account_mode_enabled: true,
      account_signed_in: true,
      trust_account_browsers: false,
      sessions: [
        sess({
          id: "acct-laptop",
          name: "Work laptop",
          approved: true,
          source: "account",
        }),
        sess({
          id: "paired-phone",
          name: "Phone",
          approved: true,
          source: "pair",
        }),
      ],
      ...p,
    });

  it("shows the account toggle and the account approval switch when account mode is on", async () => {
    cmds.webRemoteStatus.mockResolvedValue(accountStatus());
    render(<RemoteAccessSection />);
    expect(
      await screen.findByLabelText(/toggle account sign-in/i),
    ).toBeChecked();
    // Approval for account browsers is on (the trust opt-out is off).
    expect(
      screen.getByLabelText(/toggle approval for account browsers/i),
    ).toBeChecked();
  });

  it("toggling account sign-in calls webRemoteSetConfig({ accountModeEnabled })", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(
      accountStatus({ account_mode_enabled: false }),
    );
    render(<RemoteAccessSection />);
    const toggle = await screen.findByLabelText(/toggle account sign-in/i);
    expect(toggle).not.toBeChecked();

    await user.click(toggle);
    await waitFor(() =>
      expect(cmds.webRemoteSetConfig).toHaveBeenCalledWith({
        accountModeEnabled: true,
      }),
    );
  });

  it("turning account approval off calls webRemoteSetConfig({ trustAccountBrowsers: true })", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(accountStatus());
    render(<RemoteAccessSection />);

    await user.click(
      await screen.findByLabelText(/toggle approval for account browsers/i),
    );
    await waitFor(() =>
      expect(cmds.webRemoteSetConfig).toHaveBeenCalledWith({
        trustAccountBrowsers: true,
      }),
    );
  });

  it("warns when account mode is on but the desktop is signed out", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      accountStatus({ account_signed_in: false }),
    );
    render(<RemoteAccessSection />);
    expect(
      await screen.findByText(/isn't signed into a Codemux account/i),
    ).toBeInTheDocument();
  });

  it("tags account-minted vs paired devices in the list", async () => {
    cmds.webRemoteStatus.mockResolvedValue(accountStatus());
    render(<RemoteAccessSection />);
    await screen.findByText("Work laptop");
    // Both an "Account" and a "Paired" tag are present in the devices list.
    expect(screen.getAllByText("Account").length).toBeGreaterThanOrEqual(1);
    expect(screen.getAllByText("Paired").length).toBeGreaterThanOrEqual(1);
  });
});

// The from-anywhere (relay) transport: a master toggle that rides
// `web_remote_set_config`, plus a registration readout sourced from
// `web_remote_registration_status` with the live status broadcast as fallback.
describe("RemoteAccessSection — from anywhere (relay)", () => {
  const relayStatus = (p: Partial<WebRemoteStatus> = {}) =>
    status({
      enabled: true,
      running: true,
      account_signed_in: true,
      sessions: [sess({ id: "macbook", name: "MacBook Air", approved: true })],
      ...p,
    });

  it("is off by default and shows no registration readout", async () => {
    cmds.webRemoteStatus.mockResolvedValue(relayStatus());
    render(<RemoteAccessSection />);

    const toggle = await screen.findByLabelText(/toggle from-anywhere access/i);
    expect(toggle).not.toBeChecked();
    // No readout while off…
    expect(screen.queryByText(/^Registered$/)).toBeNull();
    expect(screen.queryByText(/Registering/)).toBeNull();
    // …and the card explains what turning it on does.
    expect(screen.getByText(/End-to-end encrypted/i)).toBeInTheDocument();
  });

  it("toggling calls webRemoteSetConfig({ relayModeEnabled })", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(relayStatus());
    render(<RemoteAccessSection />);

    await user.click(await screen.findByLabelText(/toggle from-anywhere access/i));
    await waitFor(() =>
      expect(cmds.webRemoteSetConfig).toHaveBeenCalledWith({
        relayModeEnabled: true,
      }),
    );
  });

  it("shows the registered readout with the device identity when on", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      relayStatus({ relay_mode_enabled: true, device_registered: true }),
    );
    cmds.webRemoteRegistrationStatus.mockResolvedValue({
      registered: true,
      device_id: "device-abc123",
      node_id: "node-xyz789",
      last_registered_at: new Date(Date.now() - 60_000).toISOString(),
      last_error: null,
    });
    render(<RemoteAccessSection />);

    expect(await screen.findByLabelText(/toggle from-anywhere access/i)).toBeChecked();
    await waitFor(() => expect(screen.getByText(/^Registered$/)).toBeInTheDocument());
    // No `name` from this (older) backend, so the id is the fallback label.
    expect(screen.getByText("device-abc123")).toBeInTheDocument();
    expect(screen.getByText("node-xyz789")).toBeInTheDocument();
    expect(
      screen.getByText(/Listed with your account\. Open app\.codemux\.org/i),
    ).toBeInTheDocument();
  });

  it("names the device by hostname when the backend reports one", async () => {
    // "Registered as vps-fra-1" is what a user recognises in the device
    // picker; the raw uuid is only meaningful when two hosts share a name.
    cmds.webRemoteStatus.mockResolvedValue(
      relayStatus({ relay_mode_enabled: true, device_registered: true }),
    );
    cmds.webRemoteRegistrationStatus.mockResolvedValue({
      registered: true,
      device_id: "device-abc123",
      name: "vps-fra-1",
      node_id: "node-xyz789",
    });
    render(<RemoteAccessSection />);

    await waitFor(() =>
      expect(screen.getByText("vps-fra-1")).toBeInTheDocument(),
    );
    expect(screen.queryByText("device-abc123")).toBeNull();
    expect(
      screen.getByLabelText(/copy device name/i),
    ).toBeInTheDocument();
  });

  it("shows a pending readout (with the last error) when registration hasn't landed", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      relayStatus({ relay_mode_enabled: true, device_registered: false }),
    );
    cmds.webRemoteRegistrationStatus.mockResolvedValue({
      registered: false,
      device_id: "device-abc123",
      node_id: null,
      last_registered_at: null,
      last_error: "control plane unreachable",
    });
    render(<RemoteAccessSection />);

    await waitFor(() =>
      expect(screen.getByText(/not registered yet/i)).toBeInTheDocument(),
    );
    expect(
      await screen.findByText(/last attempt failed: control plane unreachable/i),
    ).toBeInTheDocument();
  });

  it("warns when relay mode is on but the desktop is signed out", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      relayStatus({ relay_mode_enabled: true, account_signed_in: false }),
    );
    render(<RemoteAccessSection />);

    expect(
      await screen.findByText(/can't register for from-anywhere access/i),
    ).toBeInTheDocument();
    // The registration readout is replaced by the sign-in warning.
    expect(screen.queryByText(/^Registered$/)).toBeNull();
    expect(screen.queryByText(/Registering/)).toBeNull();
  });

  it("live-updates the readout when the state-changed event flips registration", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      relayStatus({ relay_mode_enabled: true, device_registered: false }),
    );
    cmds.webRemoteRegistrationStatus.mockResolvedValue({
      registered: false,
      device_id: "device-abc123",
    });
    render(<RemoteAccessSection />);
    // No error yet — an honest "in progress" rather than a failure.
    await waitFor(() =>
      expect(screen.getByText(/Registering…/)).toBeInTheDocument(),
    );

    cmds.webRemoteRegistrationStatus.mockResolvedValue({
      registered: true,
      device_id: "device-abc123",
      node_id: "node-xyz789",
    });
    act(() => {
      events.cb?.(
        relayStatus({ relay_mode_enabled: true, device_registered: true }),
      );
    });

    await waitFor(() => expect(screen.getByText(/^Registered$/)).toBeInTheDocument());
    expect(screen.getByText("node-xyz789")).toBeInTheDocument();
  });

  it("falls back to the status flags when the registration read fails", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      relayStatus({
        relay_mode_enabled: true,
        device_registered: true,
        iroh_node_id: "node-from-status",
      }),
    );
    cmds.webRemoteRegistrationStatus.mockRejectedValue(
      new Error("unknown command"),
    );
    render(<RemoteAccessSection />);

    await waitFor(() => expect(screen.getByText(/^Registered$/)).toBeInTheDocument());
    expect(screen.getByText("node-from-status")).toBeInTheDocument();
  });
});

// Issue #405: one kill switch, then one card per way in, each owning its own
// switch, settings, and live state.
describe("RemoteAccessSection — ways to connect", () => {
  const ways = (p: Partial<WebRemoteStatus> = {}) =>
    status({
      enabled: true,
      running: true,
      lan_enabled: true,
      account_signed_in: true,
      sessions: [],
      ...p,
    });

  it("lists From anywhere first, marked Recommended, then On my network", async () => {
    cmds.webRemoteStatus.mockResolvedValue(ways());
    render(<RemoteAccessSection />);

    const relay = await screen.findByRole("region", { name: "From anywhere" });
    const lan = screen.getByRole("region", { name: "On my network" });
    // Document order: relay card precedes the LAN card.
    expect(
      relay.compareDocumentPosition(lan) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(within(relay).getByText("Recommended")).toBeInTheDocument();
  });

  it("scopes every listener control to the On my network card", async () => {
    cmds.webRemoteStatus.mockResolvedValue(ways());
    render(<RemoteAccessSection />);

    const lan = await screen.findByRole("region", { name: "On my network" });
    expect(within(lan).getByRole("radiogroup", { name: /visible on/i })).toBeInTheDocument();
    expect(within(lan).getByLabelText(/server port/i)).toBeInTheDocument();
    expect(within(lan).getByLabelText(/toggle approval mode/i)).toBeInTheDocument();
    expect(within(lan).getByLabelText(/toggle account sign-in/i)).toBeInTheDocument();
    expect(
      within(lan).getByRole("button", { name: /create pairing link/i }),
    ).toBeInTheDocument();
    // None of it is in the relay card.
    const relay = screen.getByRole("region", { name: "From anywhere" });
    expect(within(relay).queryByRole("radiogroup")).toBeNull();
    expect(within(relay).queryByLabelText(/server port/i)).toBeNull();
  });

  it("toggling On my network calls webRemoteSetConfig({ lanEnabled })", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(ways());
    cmds.webRemoteSetConfig.mockResolvedValue(ways({ lan_enabled: false, running: false }));
    render(<RemoteAccessSection />);

    await user.click(await screen.findByLabelText(/toggle access on my network/i));
    await waitFor(() =>
      expect(cmds.webRemoteSetConfig).toHaveBeenCalledWith({ lanEnabled: false }),
    );
    // Its settings collapse with it.
    await waitFor(() =>
      expect(screen.queryByRole("radiogroup", { name: /visible on/i })).toBeNull(),
    );
  });

  it("shows a failed bind's real reason with a retry, never an endless 'starting'", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(
      ways({
        running: false,
        bind_error: "bind 0.0.0.0:4377: Address already in use (os error 98)",
      }),
    );
    cmds.webRemoteRetry.mockResolvedValue(ways());
    render(<RemoteAccessSection />);

    expect(
      await screen.findByText(/Address already in use/),
    ).toBeInTheDocument();
    expect(screen.getByText("The server couldn't start listening")).toBeInTheDocument();
    // The exposure banner tells the truth: nothing is listening.
    expect(
      screen.getByText(/nothing can reach this machine right now/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/Starting the server/i)).toBeNull();

    await user.click(screen.getByRole("button", { name: /retry starting the server/i }));
    await waitFor(() => expect(cmds.webRemoteRetry).toHaveBeenCalledTimes(1));
    expect(cmds.webRemoteEnable).not.toHaveBeenCalled();
    await waitFor(() =>
      expect(screen.getByText(/Listening on port 4377/)).toBeInTheDocument(),
    );
    expect(toast.success).toHaveBeenCalledWith("Listening on your network again.");
  });

  it("Retry surfaces a bind that still fails", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(
      ways({ running: false, bind_error: "No Tailscale address found" }),
    );
    cmds.webRemoteRetry.mockRejectedValue("Address already in use");
    render(<RemoteAccessSection />);

    await user.click(
      await screen.findByRole("button", { name: /retry starting the server/i }),
    );
    await waitFor(() =>
      expect(toast.failure).toHaveBeenCalledWith(
        "Still couldn't start the server",
        "Address already in use",
      ),
    );
  });

  it("says from-anywhere still works while only the listener is down", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      ways({
        running: false,
        bind_error: "No Tailscale address found",
        relay_mode_enabled: true,
        relay_running: true,
      }),
    );
    render(<RemoteAccessSection />);
    const lan = await screen.findByRole("region", { name: "On my network" });
    expect(within(lan).getByRole("alert")).toHaveTextContent(
      /from-anywhere access is unaffected/i,
    );
  });

  it("keeps the relay registered while the LAN listener has failed", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      ways({
        running: false,
        bind_error: "No Tailscale address found",
        relay_mode_enabled: true,
        relay_running: true,
        device_registered: true,
      }),
    );
    cmds.webRemoteRegistrationStatus.mockResolvedValue({
      registered: true,
      name: "mac-studio",
    });
    render(<RemoteAccessSection />);

    const relay = await screen.findByRole("region", { name: "From anywhere" });
    await waitFor(() =>
      expect(within(relay).getByText(/^Registered$/)).toBeInTheDocument(),
    );
    const lan = screen.getByRole("region", { name: "On my network" });
    expect(within(lan).getByText("No Tailscale address found")).toBeInTheDocument();
  });

  it("shows the live registration error with a Retry that calls webRemoteRetry", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(
      ways({
        relay_mode_enabled: true,
        relay_running: false,
        device_registered: false,
        registration_error: "relay transport couldn't start: iroh endpoint bind failed",
      }),
    );
    // The dedicated read has no error (stale); the broadcast wins.
    cmds.webRemoteRegistrationStatus.mockResolvedValue({ registered: false });
    cmds.webRemoteRetry.mockResolvedValue(
      ways({ relay_mode_enabled: true, relay_running: true, device_registered: true }),
    );
    render(<RemoteAccessSection />);

    const relay = await screen.findByRole("region", { name: "From anywhere" });
    expect(
      await within(relay).findByText(
        /last attempt failed: relay transport couldn't start: iroh endpoint bind failed/i,
      ),
    ).toBeInTheDocument();
    expect(within(relay).getByText("Not registered yet")).toBeInTheDocument();

    await user.click(
      within(relay).getByRole("button", { name: /retry registering this device/i }),
    );
    await waitFor(() => expect(cmds.webRemoteRetry).toHaveBeenCalledTimes(1));
  });

  it("opens app.codemux.org from the relay card", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(
      ways({ relay_mode_enabled: true, device_registered: true }),
    );
    cmds.webRemoteRegistrationStatus.mockResolvedValue({ registered: true });
    render(<RemoteAccessSection />);

    await user.click(
      await screen.findByRole("button", { name: /open app\.codemux\.org/i }),
    );
    expect(opener.openUrl).toHaveBeenCalledWith("https://app.codemux.org");
  });

  it("names the machine in the header once remote access is on", async () => {
    cmds.webRemoteStatus.mockResolvedValue(ways());
    cmds.webRemoteRegistrationStatus.mockResolvedValue({
      registered: false,
      name: "mac-studio",
    });
    render(<RemoteAccessSection />);
    expect(await screen.findByText("“mac-studio”")).toBeInTheDocument();
  });

  it("matches the exposure warning to the configured scope", async () => {
    cmds.webRemoteStatus.mockResolvedValue(ways({ bind_scope: "tailscale" }));
    render(<RemoteAccessSection />);
    expect(
      await screen.findByText(/listens on your Tailscale address and this device only/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/every network interface/i)).toBeNull();
  });

  it("says nothing listens on the network in a relay-only setup", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      ways({ running: false, lan_enabled: false, relay_mode_enabled: true }),
    );
    render(<RemoteAccessSection />);
    expect(
      await screen.findByText(/Nothing listens on your network/i),
    ).toBeInTheDocument();
    expect(screen.queryByText(/every network interface/i)).toBeNull();
  });

  it("lists paired devices and account browsers together under Paired browsers", async () => {
    cmds.webRemoteStatus.mockResolvedValue(
      ways({
        sessions: [
          sess({ id: "a", name: "Work laptop", approved: true, source: "account" }),
          sess({ id: "p", name: "Phone", approved: true, source: "pair" }),
          sess({ id: "w", name: "Tablet", approved: false, source: "account" }),
        ],
      }),
    );
    render(<RemoteAccessSection />);

    await screen.findByText("Work laptop");
    expect(screen.getByText(/^Paired browsers$/)).toBeInTheDocument();
    expect(screen.getByText("Phone")).toBeInTheDocument();
    expect(screen.getByText("Tablet")).toBeInTheDocument();
    expect(screen.getByText(/Waiting for approval/)).toBeInTheDocument();
  });

  it("shows one empty state when nothing is connected yet", async () => {
    cmds.webRemoteStatus.mockResolvedValue(ways());
    render(<RemoteAccessSection />);
    expect(await screen.findByText(/No browsers yet/)).toBeInTheDocument();
  });
});

describe("RemoteAccessSection — changes that would cut off this browser", () => {
  afterEach(() => {
    delete (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__;
  });

  it("asks before a browser on the network listener turns that listener off", async () => {
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(
      status({ enabled: true, running: true, lan_enabled: true }),
    );
    render(<RemoteAccessSection />);

    await user.click(await screen.findByLabelText(/toggle access on my network/i));
    expect(await screen.findByText(/Disconnect this device\?/)).toBeInTheDocument();
    expect(cmds.webRemoteSetConfig).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /continue/i }));
    await waitFor(() =>
      expect(cmds.webRemoteSetConfig).toHaveBeenCalledWith({ lanEnabled: false }),
    );
  });

  it("asks before a browser turns remote access off entirely", async () => {
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(status({ enabled: true, running: true }));
    render(<RemoteAccessSection />);

    await user.click(await screen.findByRole("switch", { name: /toggle remote access/i }));
    expect(
      await screen.findByText(/disconnects every device, including this one/i),
    ).toBeInTheDocument();
    expect(cmds.webRemoteDisable).not.toHaveBeenCalled();
  });

  it("the desktop turns a way in off without a confirmation", async () => {
    const user = userEvent.setup();
    cmds.webRemoteStatus.mockResolvedValue(
      status({ enabled: true, running: true, lan_enabled: true }),
    );
    render(<RemoteAccessSection />);

    await user.click(await screen.findByLabelText(/toggle access on my network/i));
    await waitFor(() =>
      expect(cmds.webRemoteSetConfig).toHaveBeenCalledWith({ lanEnabled: false }),
    );
    expect(screen.queryByText(/Disconnect this device\?/)).toBeNull();
  });
});

// The rebind bug: a scope/port change from the *web* client rebinds the
// server and drops this socket before web_remote_set_config can answer, so the
// invoke rejects with "connection lost" even though the change was applied.
// The old handler surfaced that as an error toast and snapped the control
// back. On a web client it must instead reflect the requested value and show a
// reconnecting affordance.
describe("RemoteAccessSection — web-client rebind disconnect", () => {
  beforeEach(() => {
    cmds.webRemoteStatus.mockResolvedValue(enabledStatus());
    (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = true;
  });
  afterEach(() => {
    delete (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__;
  });

  it("treats a scope-rebind disconnect as expected: no error toast, keeps the requested value", async () => {
    const user = userEvent.setup();
    // The jsdom origin is http://localhost → a loopback origin, which survives
    // every scope (no cutoff confirm). The rebind still drops the socket.
    cmds.webRemoteSetConfig.mockRejectedValueOnce(
      new Error("web-remote: connection lost"),
    );
    render(<RemoteAccessSection />);
    const tailscaleBtn = await screen.findByRole("radio", {
      name: /tailscale only/i,
    });

    await user.click(tailscaleBtn);
    await waitFor(() =>
      expect(cmds.webRemoteSetConfig).toHaveBeenCalledWith({ bindScope: "tailscale" }),
    );

    // Optimistic value sticks (no snap-back to this device only)…
    await waitFor(() =>
      expect(
        screen.getByRole("radio", { name: /tailscale only/i }),
      ).toHaveAttribute("aria-checked", "true"),
    );
    // …a reconnecting affordance shows instead of an error…
    expect(screen.getByText(/reconnecting to this device/i)).toBeInTheDocument();
    // …and crucially, NO error toast for the expected disconnect.
    expect(toast.error).not.toHaveBeenCalled();
    expect(toast.failure).not.toHaveBeenCalled();
  });

  it("still surfaces a genuine backend rejection as an error and reverts", async () => {
    const user = userEvent.setup();
    cmds.webRemoteSetConfig.mockRejectedValueOnce(
      new Error("No Tailscale address found — connect Tailscale or choose a different access scope"),
    );
    render(<RemoteAccessSection />);
    const tailscaleBtn = await screen.findByRole("radio", {
      name: /tailscale only/i,
    });

    await user.click(tailscaleBtn);
    await waitFor(() => expect(toast.failure).toHaveBeenCalled());
    // Reverted: the control snaps back to the server's actual scope.
    await waitFor(() =>
      expect(
        screen.getByRole("radio", { name: /this device only/i }),
      ).toHaveAttribute("aria-checked", "true"),
    );
    expect(screen.queryByText(/reconnecting to this device/i)).toBeNull();
  });
});
