import { describe, it, expect, vi, beforeEach } from "vitest";

vi.mock("@tauri-apps/api/core", () => ({
  invoke: vi.fn().mockResolvedValue(undefined),
  Channel: class {},
}));

import { invoke } from "@tauri-apps/api/core";
import {
  webRemoteRequestUpdate,
  webRemotePublishUpdateAvailable,
} from "./commands";

const mockInvoke = vi.mocked(invoke);

beforeEach(() => {
  mockInvoke.mockClear();
});

describe("webRemoteRequestUpdate", () => {
  it("invokes web_remote_request_update with no args", async () => {
    await webRemoteRequestUpdate();
    expect(mockInvoke).toHaveBeenCalledTimes(1);
    expect(mockInvoke).toHaveBeenCalledWith("web_remote_request_update");
  });
});

describe("webRemotePublishUpdateAvailable", () => {
  it("forwards availability + version so web clients can prompt", async () => {
    await webRemotePublishUpdateAvailable(true, "2.0.1");
    expect(mockInvoke).toHaveBeenCalledWith("web_remote_publish_update_available", {
      available: true,
      version: "2.0.1",
    });
  });

  it("passes a null version when clearing availability", async () => {
    await webRemotePublishUpdateAvailable(false, null);
    expect(mockInvoke).toHaveBeenCalledWith("web_remote_publish_update_available", {
      available: false,
      version: null,
    });
  });
});
