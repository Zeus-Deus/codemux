import { describe, it, expect, beforeEach } from "vitest";
import { setJumpTargets, getJumpTarget } from "./sidebar-inbox-jump";

beforeEach(() => {
  setJumpTargets([]);
});

describe("sidebar-inbox jump targets", () => {
  it("resolves 1-based slots to the ordered ids and null outside them", () => {
    setJumpTargets(["ws-a", "ws-b"]);
    expect(getJumpTarget(1)).toBe("ws-a");
    expect(getJumpTarget(2)).toBe("ws-b");
    expect(getJumpTarget(3)).toBeNull();
    expect(getJumpTarget(0)).toBeNull();
    expect(getJumpTarget(-1)).toBeNull();
  });

  it("returns null once the targets are cleared (e.g. on unmount)", () => {
    setJumpTargets(["ws-a", "ws-b"]);
    setJumpTargets([]);
    expect(getJumpTarget(1)).toBeNull();
  });
});
