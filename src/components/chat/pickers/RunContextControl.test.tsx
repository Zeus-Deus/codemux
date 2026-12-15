/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { host, status } from "@/components/devices/host-fixtures.test-utils";
import { mockMobileLayout } from "@/components/mobile/test-layout";
import type { HostStatusView, HostView } from "@/tauri/commands";

let hosts: HostView[] = [];
let statuses: Record<number, HostStatusView> = {};
let localName: string | null = "ai-node";
const setShowSettingsMock = vi.fn();

vi.mock("@/stores/hosts-store", () => ({ useHosts: () => hosts }));
vi.mock("@/stores/host-status-store", () => ({
  useHostStatuses: () => statuses,
}));
vi.mock("@/stores/local-device-store", () => ({
  useLocalDeviceName: () => localName,
}));
vi.mock("@/stores/ui-store", () => ({
  useUIStore: vi.fn((selector: (s: unknown) => unknown) =>
    selector({ setShowSettings: setShowSettingsMock }),
  ),
}));

import { DeviceControl, WorkspaceControl } from "./RunContextControl";
import type { ComponentProps } from "react";
import { useAddDeviceDialogStore } from "@/stores/add-device-dialog-store";

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

beforeEach(() => {
  hosts = [];
  statuses = {};
  localName = "ai-node";
  setShowSettingsMock.mockClear();
  useAddDeviceDialogStore.setState({ open: false });
});

type RunContextControlProps = ComponentProps<typeof DeviceControl> &
  ComponentProps<typeof WorkspaceControl> & { showWorkspace: boolean };

function renderControl(overrides: Partial<RunContextControlProps> = {}) {
  const props: RunContextControlProps = {
    hostId: null,
    onChangeHostId: vi.fn(),
    showWorkspace: false,
    checkoutMode: "worktree",
    worktreeName: "",
    onChangeCheckoutMode: vi.fn(),
    onChangeWorktreeName: vi.fn(),
    ...overrides,
  };
  render(
    <div data-chat-landing>
      <DeviceControl {...props} />
      {props.showWorkspace && <WorkspaceControl {...props} />}
      <textarea data-composer-input aria-label="Message" />
    </div>,
  );
  return props;
}

function trigger() {
  return screen.getByRole("button", { name: /^Run on:/ });
}

describe("RunContextControl", () => {
  it("names the paired desktop and lets a phone edit a worktree without committing on Back", async () => {
    mockMobileLayout();
    vi.stubGlobal("__CODEMUX_REMOTE__", true);
    hosts = [host(7, "homelab")];
    const user = userEvent.setup();
    const { onChangeWorktreeName, onChangeCheckoutMode } = renderControl({
      showWorkspace: true,
      checkoutMode: "current",
    });
    expect(trigger()).toHaveAccessibleName("Run on: Paired desktop");
    await user.click(trigger());
    const sheet = await screen.findByRole("dialog", { name: "Run on" });
    expect(within(sheet).getByText("paired desktop")).toBeInTheDocument();
    await user.click(within(sheet).getByText("paired desktop"));
    await user.click(screen.getByRole("button", { name: "Workspace: Current checkout" }));
    const workspace = await screen.findByRole("dialog", { name: "Workspace" });
    await user.click(within(workspace).getByRole("button", { name: "Rename worktree" }));
    const input = screen.getByRole("textbox", { name: "Worktree name" });
    expect(input).toHaveFocus();
    await user.type(input, "scratch");
    await user.click(screen.getByRole("button", { name: "Back" }));
    expect(onChangeCheckoutMode).not.toHaveBeenCalled();
    expect(onChangeWorktreeName).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Rename worktree" }));
    await user.type(screen.getByRole("textbox"), " layout-audit ");
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(onChangeCheckoutMode).toHaveBeenCalledWith("worktree");
    expect(onChangeWorktreeName).toHaveBeenCalledTimes(1);
    expect(onChangeWorktreeName).toHaveBeenCalledWith("layout-audit");
  });

  describe("device", () => {
    it("names this device generically, while the menu row carries the hostname", async () => {
      const user = userEvent.setup();
      renderControl();
      expect(trigger()).toHaveAccessibleName("Run on: This device");

      await user.click(trigger());
      const local = (await screen.findByText("this device")).closest("[cmdk-item]");
      expect(local).toHaveTextContent("ai-node");
      expect(local).toContainElement(screen.getByLabelText("Selected"));
    });

    it("shows the device name when a device is selected", () => {
      hosts = [host(7, "homelab"), host(8, "vps-fra")];
      renderControl({ hostId: 7 });
      expect(trigger()).toHaveAccessibleName("Run on: homelab");
    });

    it("shows a neutral label, with no row checked, for a device the list doesn't know", async () => {
      // The send still goes to that device (e.g. the list failed to load),
      // so the control must not claim this machine.
      const user = userEvent.setup();
      hosts = [host(7, "homelab")];
      renderControl({ hostId: 999 });
      expect(trigger()).toHaveAccessibleName("Run on: Device unavailable");

      await user.click(trigger());
      await screen.findByText("this device");
      expect(screen.queryByLabelText("Selected")).toBeNull();
    });

    it("lists this device and every device with its live status", async () => {
      const user = userEvent.setup();
      hosts = [host(1, "homelab"), host(2, "zeus"), host(3, "nas"), host(4, "pi")];
      statuses = {
        1: status(1, { reachable: true }),
        2: status(2, { reachable: true, last_error: "codemux-remote is not installed" }),
        3: status(3),
        4: status(4, { probed: false }),
      };
      renderControl();
      await user.click(trigger());

      expect(await screen.findByText("this device")).toBeInTheDocument();
      const row = (id: number) =>
        document.querySelector<HTMLElement>(`[data-host-id="${id}"]`)!;
      // One line each: name and status; the SSH address is the tooltip.
      expect(row(1)).toHaveTextContent(/homelab.*online/);
      expect(row(1)).toHaveAttribute("title", "SSH deus@homelab · Online");
      expect(row(2)).toHaveTextContent(/zeus.*needs setup/);
      expect(row(3)).toHaveTextContent(/nas.*offline/);
      expect(row(4)).toHaveTextContent(/pi.*checking…/);
    });

    it("reports the picked device, and null for this device", async () => {
      const user = userEvent.setup();
      hosts = [host(7, "homelab")];
      const { onChangeHostId } = renderControl({ hostId: 7 });

      await user.click(trigger());
      await user.click(await screen.findByText("this device"));
      expect(onChangeHostId).toHaveBeenLastCalledWith(null);

      await user.click(trigger());
      const row = document.querySelector<HTMLElement>('[data-host-id="7"]');
      expect(row).not.toBeNull();
      await user.click(row!);
      expect(onChangeHostId).toHaveBeenLastCalledWith(7);
      expect(screen.getByRole("textbox", { name: "Message" })).toHaveFocus();
    });

    it("offers Add a device… with no devices and opens the add dialog in Settings", async () => {
      const user = userEvent.setup();
      renderControl();
      await user.click(trigger());
      await user.click(await screen.findByRole("button", { name: "Add a device…" }));
      expect(setShowSettingsMock).toHaveBeenCalledWith(true, "hosts");
      expect(useAddDeviceDialogStore.getState().open).toBe(true);
    });

    it("offers Manage devices… once a device exists, without opening the add dialog", async () => {
      const user = userEvent.setup();
      hosts = [host(7, "homelab")];
      renderControl();
      await user.click(trigger());
      await user.click(await screen.findByRole("button", { name: "Manage devices…" }));
      expect(setShowSettingsMock).toHaveBeenCalledWith(true, "hosts");
      expect(useAddDeviceDialogStore.getState().open).toBe(false);
    });

    it("keeps this device on offer when the device list failed to load", async () => {
      // The draft keeps its remote target while the host store errors, so
      // the menu must still offer the way back to this device.
      const user = userEvent.setup();
      const { onChangeHostId } = renderControl({ hostId: 999, showWorkspace: true });
      await user.click(trigger());
      await user.click(await screen.findByText("this device"));
      expect(onChangeHostId).toHaveBeenLastCalledWith(null);
    });

    it("does not open while disabled", async () => {
      const user = userEvent.setup();
      renderControl({ disabled: true });
      await user.click(trigger());
      expect(screen.queryByText("this device")).toBeNull();
    });
  });

  describe("workspace", () => {
    const workspaceTrigger = () => screen.getByRole("button", { name: /^Workspace:/ });

    it("names the selected checkout or worktree", () => {
      renderControl({ showWorkspace: true, checkoutMode: "worktree" });
      expect(workspaceTrigger()).toHaveAccessibleName("Workspace: New worktree");
      cleanup();
      renderControl({ showWorkspace: true, checkoutMode: "worktree", worktreeName: "fix-login" });
      expect(workspaceTrigger()).toHaveAccessibleName("Workspace: fix-login");
      cleanup();
      renderControl({ showWorkspace: true, checkoutMode: "current" });
      expect(workspaceTrigger()).toHaveAccessibleName("Workspace: Current checkout");
    });

    it("keeps device settings and workspace options in separate menus", async () => {
      const user = userEvent.setup();
      hosts = [host(7, "homelab")];
      renderControl({ showWorkspace: true });
      await user.click(workspaceTrigger());
      const workspace = within(await screen.findByRole("dialog", { name: "Workspace" }));
      expect(workspace.queryByText("homelab")).toBeNull();
      await user.keyboard("{Escape}");
      expect(workspaceTrigger()).toHaveFocus();
      await user.click(trigger());
      const devices = within(await screen.findByRole("dialog", { name: "Run on" }));
      expect(devices.getByText("homelab")).toBeInTheDocument();
      expect(devices.queryByText("Current checkout")).toBeNull();
    });

    it("reports the picked checkout mode", async () => {
      const user = userEvent.setup();
      const { onChangeCheckoutMode } = renderControl({
        showWorkspace: true,
        checkoutMode: "worktree",
      });
      await user.click(workspaceTrigger());
      await user.click(await screen.findByText("Current checkout"));
      expect(onChangeCheckoutMode).toHaveBeenLastCalledWith("current");
    });

    it("renames the worktree in place from the pencil, saving on Enter", async () => {
      const user = userEvent.setup();
      const { onChangeWorktreeName, onChangeCheckoutMode } = renderControl({
        showWorkspace: true,
        checkoutMode: "worktree",
      });
      await user.click(workspaceTrigger());
      await user.click(await screen.findByRole("button", { name: "Rename worktree" }));
      const input = screen.getByRole("textbox", { name: "Worktree name" });
      expect(input).toHaveFocus();
      await user.type(input, "fix-login{Enter}");

      expect(onChangeWorktreeName).toHaveBeenCalledTimes(1);
      expect(onChangeWorktreeName).toHaveBeenCalledWith("fix-login");
      expect(onChangeCheckoutMode).not.toHaveBeenCalled();
      // The menu stays open on the workspace choices.
      expect(screen.queryByRole("textbox", { name: "Worktree name" })).toBeNull();
      expect(screen.getByText("Current checkout")).toBeInTheDocument();
    });

    it("opens the rename from the keyboard without picking the highlighted row", async () => {
      const user = userEvent.setup();
      hosts = [host(7, "homelab")];
      const { onChangeHostId, onChangeCheckoutMode } = renderControl({
        hostId: 7,
        showWorkspace: true,
        checkoutMode: "worktree",
      });
      await user.click(workspaceTrigger());
      screen.getByRole("button", { name: "Rename worktree" }).focus();
      await user.keyboard("{Enter}");

      expect(screen.getByRole("textbox", { name: "Worktree name" })).toHaveFocus();
      expect(onChangeHostId).not.toHaveBeenCalled();
      expect(onChangeCheckoutMode).not.toHaveBeenCalled();
    });

    it("leaves the editor open while Enter confirms an IME candidate", async () => {
      const user = userEvent.setup();
      const { onChangeWorktreeName } = renderControl({ showWorkspace: true });
      await user.click(workspaceTrigger());
      await user.click(await screen.findByRole("button", { name: "Rename worktree" }));
      const input = screen.getByRole("textbox", { name: "Worktree name" });
      fireEvent.change(input, { target: { value: "修正" } });
      fireEvent.keyDown(input, { key: "Enter", isComposing: true });
      expect(screen.getByRole("textbox", { name: "Worktree name" })).toBeInTheDocument();
      expect(onChangeWorktreeName).not.toHaveBeenCalled();

      fireEvent.keyDown(input, { key: "Enter" });
      expect(onChangeWorktreeName).toHaveBeenCalledWith("修正");
    });

    it("switches to a new worktree when renaming from the current checkout", async () => {
      const user = userEvent.setup();
      const { onChangeCheckoutMode } = renderControl({
        showWorkspace: true,
        checkoutMode: "current",
      });
      await user.click(workspaceTrigger());
      await user.click(await screen.findByRole("button", { name: "Rename worktree" }));
      expect(onChangeCheckoutMode).toHaveBeenCalledWith("worktree");
    });

    it("reverts on Escape without closing the menu", async () => {
      const user = userEvent.setup();
      const { onChangeWorktreeName } = renderControl({
        showWorkspace: true,
        worktreeName: "old-name",
      });
      await user.click(workspaceTrigger());
      await user.click(await screen.findByRole("button", { name: "Rename worktree" }));
      const input = screen.getByRole("textbox", { name: "Worktree name" });
      expect(input).toHaveValue("old-name");
      await user.clear(input);
      await user.type(input, "new-name{Escape}");

      expect(onChangeWorktreeName).not.toHaveBeenCalled();
      expect(screen.queryByRole("textbox", { name: "Worktree name" })).toBeNull();
      expect(screen.getByText("Current checkout")).toBeInTheDocument();
    });

    it("shows a typed name faintly on the New worktree row", async () => {
      const user = userEvent.setup();
      renderControl({ showWorkspace: true, worktreeName: "fix-login" });
      await user.click(workspaceTrigger());
      const row = (await screen.findByText("New worktree")).closest("[cmdk-item]");
      expect(row).toHaveTextContent("fix-login");
    });

    it("renames the highlighted New worktree row with F2", async () => {
      const user = userEvent.setup();
      renderControl({ showWorkspace: true, checkoutMode: "current" });
      await user.click(workspaceTrigger());
      await screen.findByText("Workspace");
      // First row (Current checkout) starts highlighted; move to New worktree.
      await user.keyboard("{ArrowDown}{F2}");
      expect(screen.getByRole("textbox", { name: "Worktree name" })).toHaveFocus();
    });
  });
});
