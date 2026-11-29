/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { registry } from "@/contrib/registry";
import { usePluginsStore } from "@/contrib/plugins-store";
import { pluginsCatalog } from "@/contrib/ipc";
import type { PluginSetupStatus } from "@/contrib/plugin";
import { SETTINGS_PAGES_AREA } from "@/sdk/areas";

vi.mock("@/contrib/ipc", () => ({
  pluginsRemove: vi.fn(),
  pluginsRevealRoot: vi.fn(),
  pluginsCatalog: vi.fn(async () => ({
    catalog: { schemaVersion: 1, revision: 1, plugins: [], blocked: [] },
    fetchedAt: null,
    error: null,
  })),
}));
vi.mock("@/lib/toast", () => ({ reportFailure: () => () => {}, toast: { success: vi.fn(), error: vi.fn() } }));

import { PluginsSettings } from "./plugins-settings";

const disposers: (() => void)[] = [];
afterEach(() => {
  cleanup();
  for (const dispose of disposers.splice(0)) dispose();
  usePluginsStore.setState({ records: {}, decisions: {} });
});

function setup(status?: { get: () => PluginSetupStatus | null; subscribe: (fn: () => void) => () => void }) {
  usePluginsStore.setState({
    records: {
      demo: { id: "demo", name: "Demo", kind: "bundled", status: "loaded", tier: "official", defaultEnabled: true },
      plain: { id: "plain", name: "Plain", kind: "bundled", status: "loaded", tier: "official", defaultEnabled: true },
    },
  });
  disposers.push(registry.register({
    id: "demo:settings", source: "plugin:demo", area: SETTINGS_PAGES_AREA, title: "Demo", render: () => null,
    data: { pluginId: "demo", status },
  }));
}

describe("plugin rows", () => {
  it("explains the network Git pause and disables Git-backed install and update controls", async () => {
    vi.mocked(pluginsCatalog).mockResolvedValueOnce({
      catalog: {
        schemaVersion: 1,
        revision: 1,
        plugins: [{
          id: "catalog-plugin",
          name: "Catalog plugin",
          description: "Example",
          tier: "official",
          repo: "https://github.com/example/plugin",
          sha: "a".repeat(40),
          screenshots: [],
        }],
        blocked: [],
      },
      fetchedAt: null,
      error: null,
    });
    usePluginsStore.setState({
      records: {
        git: {
          id: "git",
          name: "Git plugin",
          kind: "disk",
          status: "disabled",
          tier: "unverified",
          file: "/plugins/git/plugin.js",
          origin: { source: "git", repo: "https://github.com/example/plugin", sha: "a".repeat(40) },
        },
      },
    });

    render(<PluginsSettings />);
    expect(screen.getByText(/Network Git plugin installs and updates are temporarily paused/)).toBeVisible();
    expect(screen.getByRole("button", { name: "Install from GitHub URL…" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Open plugins folder" })).toBeEnabled();
    const catalogRow = (await screen.findByText("Catalog plugin")).closest("[data-catalog-row]");
    if (!(catalogRow instanceof HTMLElement)) throw new Error("catalog row missing");
    expect(within(catalogRow).getByRole("button", { name: "Install" })).toBeDisabled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Git plugin actions" }));
    expect(screen.getByRole("menuitem", { name: "Update…" })).toHaveAttribute("data-disabled");
  });

  it("shows a visible Settings action only for plugins with a settings page", async () => {
    setup();
    const onOpenSettings = vi.fn();
    render(<PluginsSettings onOpenSettings={onOpenSettings} />);
    const row = document.querySelector('[data-plugin-row="demo"]') as HTMLElement;
    await userEvent.setup().click(screen.getByRole("button", { name: "Settings" }));
    expect(onOpenSettings).toHaveBeenCalledWith("demo");
    expect(row).toContainElement(screen.getByRole("button", { name: "Settings" }));
    expect(screen.getAllByRole("button", { name: "Settings" })).toHaveLength(1);
    // A bundled plugin without a folder needs no overflow menu.
    expect(screen.queryByRole("button", { name: "Demo actions" })).toBeNull();
  });

  it("shows the plugin's setup status separately from its switch and follows changes", () => {
    let current: PluginSetupStatus = { label: "Setup needed · driver not installed", tone: "attention" };
    const listeners = new Set<() => void>();
    setup({ get: () => current, subscribe: (fn) => { listeners.add(fn); return () => listeners.delete(fn); } });
    render(<PluginsSettings onOpenSettings={() => {}} />);
    expect(screen.getByText("Setup needed · driver not installed").closest("[data-plugin-setup]")).toHaveAttribute("data-plugin-setup", "attention");
    expect(screen.getByRole("switch", { name: "Turn off Demo" })).toBeChecked();
    act(() => {
      current = { label: "Ready to use", tone: "ready" };
      for (const fn of listeners) fn();
    });
    expect(screen.getByText("Ready to use").closest("[data-plugin-setup]")).toHaveAttribute("data-plugin-setup", "ready");
    expect(document.querySelector('[data-plugin-row="plain"] [data-plugin-setup]')).toBeNull();
  });

  it.each([
    ["get", { get: () => { throw new Error("status broke"); }, subscribe: () => () => {} }],
    ["subscribe", { get: () => null, subscribe: () => { throw new Error("subscribe broke"); } }],
  ])("contains a setup status whose %s throws to that plugin's slot", async (_name, status) => {
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    setup(status);
    render(<PluginsSettings onOpenSettings={() => {}} />);
    expect(document.querySelector('[data-plugin-error="demo:settings"]')).toHaveTextContent("failed");
    expect(screen.getByRole("switch", { name: "Turn off Plain" })).toBeChecked();
    expect(screen.getByRole("button", { name: "Settings" })).toBeVisible();
    // The failing plugin can still be turned off.
    await userEvent.setup().click(screen.getByRole("switch", { name: "Turn off Demo" }));
    expect(usePluginsStore.getState().decisions.demo).toBe(false);
    expect(screen.getByRole("switch", { name: "Turn on Demo" })).not.toBeChecked();
    error.mockRestore();
  });
});
