import { beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn(() => Promise.resolve()),
  Channel: class {},
}));

import { invoke } from "@tauri-apps/api/core";
import {
  webRemoteApproveSession,
  webRemoteCreatePairing,
  webRemoteDisable,
  webRemoteEnable,
  webRemoteListEndpoints,
  webRemoteListSessions,
  webRemoteRejectSession,
  webRemoteRevokeSession,
  webRemoteSetConfig,
  webRemoteStatus,
} from "@/tauri/commands";

const invokeMock = invoke as unknown as ReturnType<typeof vi.fn>;

beforeEach(() => invokeMock.mockReset().mockResolvedValue(undefined));

describe("web_remote_* command wrappers", () => {
  it("maps the argument-free reads/mutators to their command names", () => {
    webRemoteStatus();
    webRemoteEnable();
    webRemoteDisable();
    webRemoteCreatePairing();
    webRemoteListEndpoints();
    webRemoteListSessions();

    expect(invokeMock).toHaveBeenNthCalledWith(1, "web_remote_status");
    expect(invokeMock).toHaveBeenNthCalledWith(2, "web_remote_enable");
    expect(invokeMock).toHaveBeenNthCalledWith(3, "web_remote_disable");
    expect(invokeMock).toHaveBeenNthCalledWith(4, "web_remote_create_pairing");
    expect(invokeMock).toHaveBeenNthCalledWith(5, "web_remote_list_endpoints");
    expect(invokeMock).toHaveBeenNthCalledWith(6, "web_remote_list_sessions");
  });

  it.each([
    ["port", 5000],
    ["requireApproval", true],
    ["bindScope", "tailscale"],
    ["accountModeEnabled", true],
    ["trustAccountBrowsers", true],
    ["relayModeEnabled", true],
    ["lanEnabled", false],
  ] as const)("set_config sends %s and nulls every other field", (field, value) => {
    webRemoteSetConfig({ [field]: value });
    expect(invokeMock).toHaveBeenLastCalledWith("web_remote_set_config", {
      port: null,
      requireApproval: null,
      bindScope: null,
      accountModeEnabled: null,
      trustAccountBrowsers: null,
      relayModeEnabled: null,
      lanEnabled: null,
      [field]: value,
    });
  });

  it("session mutators pass the sessionId through", () => {
    webRemoteRevokeSession("s-1");
    expect(invokeMock).toHaveBeenLastCalledWith("web_remote_revoke_session", {
      sessionId: "s-1",
    });

    webRemoteApproveSession("s-2");
    expect(invokeMock).toHaveBeenLastCalledWith("web_remote_approve_session", {
      sessionId: "s-2",
    });

    webRemoteRejectSession("s-3");
    expect(invokeMock).toHaveBeenLastCalledWith("web_remote_reject_session", {
      sessionId: "s-3",
    });
  });
});
