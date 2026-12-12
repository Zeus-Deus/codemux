import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/tauri/commands", () => ({
  agentChatCreatePane: vi.fn(async () => "pane-new"),
}));

import { agentChatCreatePane } from "@/tauri/commands";
import { useProviderRuntimeIntent } from "@/stores/provider-runtime-intent-store";
import { useSettingsStore } from "@/stores/settings-store";
import { launchAgentChatPane } from "./launch-pane";

describe("launchAgentChatPane", () => {
  beforeEach(() => {
    useProviderRuntimeIntent.getState().reset();
    useSettingsStore.setState({ settings: {} });
    vi.mocked(agentChatCreatePane).mockClear();
  });

  it("records runtime intent for the launched provider before creating the pane", async () => {
    let intentAtCreate: boolean | undefined;
    vi.mocked(agentChatCreatePane).mockImplementationOnce(async () => {
      intentAtCreate = useProviderRuntimeIntent.getState().providers.codex === true;
      return "pane-new";
    });

    await expect(
      launchAgentChatPane("ws-1", "codex", "/repo", "new_tab"),
    ).resolves.toBe("pane-new");
    expect(intentAtCreate).toBe(true);
    expect(agentChatCreatePane).toHaveBeenCalledWith(
      "ws-1",
      "codex",
      "/repo",
      "new_tab",
    );
  });

  it("forwards a pre-minted thread id so the pane is published already bound", async () => {
    // Multi-client guard: an unbound pane is a window in which another
    // client can mount it, see no thread, and start a rival session on
    // it. Promotion passes the draft's thread id to close that window.
    await launchAgentChatPane("ws-1", "claude", "/repo", null, "thread-abc");
    expect(agentChatCreatePane).toHaveBeenCalledWith(
      "ws-1",
      "claude",
      "/repo",
      null,
      "thread-abc",
    );
  });

  it("uses the automatic Claude fallback when nothing else is configured", async () => {
    await launchAgentChatPane("ws-1", null, "/repo");
    expect(useProviderRuntimeIntent.getState().providers.claude).toBe(true);
    expect(useProviderRuntimeIntent.getState().providers.codex).toBeUndefined();
    expect(agentChatCreatePane).toHaveBeenCalledWith("ws-1", "claude", "/repo");
  });

  it("records intent only for the chosen default and leaves explicit providers alone", async () => {
    useSettingsStore.setState({ settings: { "chat.default_provider": "codex" } });
    await launchAgentChatPane("ws-1", null, "/repo");
    expect(useProviderRuntimeIntent.getState().providers).toEqual({ codex: true });
    expect(agentChatCreatePane).toHaveBeenLastCalledWith("ws-1", "codex", "/repo");
    await launchAgentChatPane("ws-1", "claude", "/repo", null, "existing");
    expect(agentChatCreatePane).toHaveBeenLastCalledWith("ws-1", "claude", "/repo", null, "existing");
  });
});
