/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { TooltipProvider } from "@/components/ui/tooltip";
import { mockMobileLayout } from "@/components/mobile/test-layout";
import { useRemoteConnectionStore } from "@/remote/remote-connection-store";
import {
  RemoteConnectionBanner,
  RemoteConnectionChip,
} from "./remote-connection-indicator";

function setRemote(on: boolean) {
  (window as { __CODEMUX_REMOTE__?: boolean }).__CODEMUX_REMOTE__ = on
    ? true
    : undefined;
}

function renderChip() {
  return render(
    <TooltipProvider delayDuration={0}>
      <RemoteConnectionChip />
    </TooltipProvider>,
  );
}

beforeEach(() => {
  useRemoteConnectionStore.setState({
    status: null,
    host: "",
    offlineMessage: null,
  });
  setRemote(true);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  setRemote(false);
});

describe("RemoteConnectionChip", () => {
  it("renders a quiet 'Remote' chip that carries the full host in its label + tooltip when connected on the web client", async () => {
    useRemoteConnectionStore.getState().setConnected("127.0.0.1:4379");
    renderChip();
    const chip = screen.getByTestId("remote-connection-chip");
    expect(chip).toHaveTextContent("Remote");
    // Steady state is quiet: it must not scream "polite" live-region updates.
    expect(chip).toHaveAttribute("aria-live", "off");
    // Not a floating pill: the host lives in the accessible label + tooltip.
    expect(chip).toHaveAttribute(
      "aria-label",
      "Remote — connected to 127.0.0.1:4379",
    );
    await userEvent.hover(chip);
    await waitFor(() =>
      expect(
        screen.getAllByText("Remote — connected to 127.0.0.1:4379").length,
      ).toBeGreaterThan(0),
    );
  });

  it("renders nothing on desktop (non-remote), even if the store somehow has a status", () => {
    setRemote(false);
    useRemoteConnectionStore.getState().setConnected("127.0.0.1:4379");
    renderChip();
    expect(screen.queryByTestId("remote-connection-chip")).toBeNull();
  });

  it("renders nothing for the degraded states (those belong to the banner)", () => {
    useRemoteConnectionStore.getState().setReconnecting("127.0.0.1:4379");
    renderChip();
    expect(screen.queryByTestId("remote-connection-chip")).toBeNull();

    useRemoteConnectionStore.getState().setOffline();
    expect(screen.queryByTestId("remote-connection-chip")).toBeNull();
  });
});

describe("RemoteConnectionBanner", () => {
  it("announces interruptions once below the mobile header and keeps recovery instructions intact", () => {
    mockMobileLayout();
    const connection = useRemoteConnectionStore.getState();
    connection.setReconnecting("an-unusually-long-host.local:4379");
    render(<><RemoteConnectionBanner /><RemoteConnectionBanner inline /></>);
    const banner = screen.getByRole("status");
    expect(banner).toHaveTextContent(/^Reconnecting…$/);
    expect(banner).not.toHaveClass("fixed");
    const message = "This desktop is offline. Reopen Codemux on the paired computer to continue.";
    act(() => connection.setOffline(message));
    expect(screen.getByText(message)).not.toHaveClass("truncate");
    act(() => connection.setConnected("host"));
    expect(screen.queryByRole("status")).toBeNull();
  });

  it("shows a centred reconnecting banner with the working symbol while backing off", () => {
    useRemoteConnectionStore.getState().setReconnecting("127.0.0.1:4379");
    render(<RemoteConnectionBanner />);
    const banner = screen.getByTestId("remote-connection-banner");
    expect(banner).toHaveTextContent("Reconnecting to 127.0.0.1:4379…");
    expect(banner).toHaveAttribute("data-state", "reconnecting");
    expect(banner).toHaveAttribute("aria-live", "polite");
    // Loud = centered fixed overlay, never the old bottom-left anchor.
    expect(banner.className).toContain("fixed");
    expect(banner.className).toContain("-translate-x-1/2");
    expect(
      banner.querySelector('[data-slot="status-symbol"]'),
    ).toHaveAttribute("data-status-kind", "working");
  });

  it("shows a centred banner in the failed tone with the revoked message when offline", () => {
    useRemoteConnectionStore.getState().setOffline("Remote access revoked");
    render(<RemoteConnectionBanner />);
    const banner = screen.getByTestId("remote-connection-banner");
    expect(banner).toHaveTextContent("Remote access revoked");
    expect(banner).toHaveAttribute("data-state", "offline");
    expect(banner.className).toContain("text-bad");
    expect(
      banner.querySelector('[data-slot="status-symbol"]'),
    ).toHaveAttribute("data-status-kind", "failed");
  });

  it("renders nothing while connected (the quiet chip owns that state)", () => {
    useRemoteConnectionStore.getState().setConnected("127.0.0.1:4379");
    render(<RemoteConnectionBanner />);
    expect(screen.queryByTestId("remote-connection-banner")).toBeNull();
  });

  it("renders nothing on desktop (non-remote)", () => {
    setRemote(false);
    useRemoteConnectionStore.getState().setReconnecting("127.0.0.1:4379");
    render(<RemoteConnectionBanner />);
    expect(screen.queryByTestId("remote-connection-banner")).toBeNull();
  });
});
