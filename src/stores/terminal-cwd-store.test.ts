import { describe, it, expect, beforeEach } from "vitest";
import { useTerminalCwdStore, parseOsc7 } from "./terminal-cwd-store";

const store = () => useTerminalCwdStore.getState();

beforeEach(() => {
  useTerminalCwdStore.setState({ cwds: {} });
});

describe("terminal cwd store", () => {
  it("records a cwd from either source", () => {
    store().setCwd("s1", "/a/b", "osc7");
    store().setCwd("s2", "/c/d", "proc");
    expect(store().cwds.s1).toEqual({ cwd: "/a/b", source: "osc7" });
    expect(store().cwds.s2).toEqual({ cwd: "/c/d", source: "proc" });
  });

  describe("osc7-wins precedence", () => {
    it("rejects proc writes and polled batches over an existing osc7 value", () => {
      store().setCwd("s1", "/from/osc7", "osc7");
      store().setCwd("s1", "/from/proc", "proc");
      store().setPolledCwds({ s1: "/from/proc" });
      expect(store().cwds.s1).toEqual({ cwd: "/from/osc7", source: "osc7" });
    });

    it("lets proc update its own value and osc7 upgrade it", () => {
      store().setCwd("s1", "/one", "proc");
      store().setPolledCwds({ s1: "/two" });
      expect(store().cwds.s1.cwd).toBe("/two");
      store().setCwd("s1", "/from/osc7", "osc7");
      expect(store().cwds.s1).toEqual({ cwd: "/from/osc7", source: "osc7" });
    });
  });

  it("keeps the same state object for no-op writes, a new one for real changes", () => {
    store().setCwd("s1", "/a", "proc");
    const before = useTerminalCwdStore.getState().cwds;
    store().setPolledCwds({ s1: "/a" });
    store().setCwd("s1", "/a", "proc");
    store().clearCwd("nope");
    store().pruneCwds(new Set(["s1", "also-not-stored"]));
    expect(useTerminalCwdStore.getState().cwds).toBe(before);

    store().setPolledCwds({ s1: "/b" });
    expect(useTerminalCwdStore.getState().cwds).not.toBe(before);
  });

  describe("osc7SessionIds", () => {
    it("lists only the osc7-backed sessions so the poller can skip them", () => {
      store().setCwd("s1", "/a", "osc7");
      store().setCwd("s2", "/b", "proc");
      store().setCwd("s3", "/c", "osc7");
      expect(store().osc7SessionIds()).toEqual(new Set(["s1", "s3"]));
    });
  });

  it("clearCwd forgets a closed session", () => {
    store().setCwd("s1", "/a", "osc7");
    store().clearCwd("s1");
    expect(store().cwds.s1).toBeUndefined();
  });

  describe("pruneCwds", () => {
    it("drops every dead session in a single store write", () => {
      store().setCwd("live1", "/a", "osc7");
      store().setCwd("dead1", "/b", "proc");
      store().setCwd("dead2", "/c", "osc7");
      store().setCwd("live2", "/d", "proc");

      let notifications = 0;
      const unsubscribe = useTerminalCwdStore.subscribe(() => {
        notifications += 1;
      });
      store().pruneCwds(new Set(["live1", "live2"]));
      unsubscribe();

      expect(notifications).toBe(1);
      expect(Object.keys(store().cwds).sort()).toEqual(["live1", "live2"]);
      expect(store().cwds.live1).toEqual({ cwd: "/a", source: "osc7" });
    });

  });
});

describe("parseOsc7", () => {
  it.each([
    ["file://myhost/home/zeus/proj", "/home/zeus/proj"],
    ["file:///home/zeus/proj", "/home/zeus/proj"],
    // Percent-decodes spaces and unicode.
    ["file:///home/zeus/my%20docs", "/home/zeus/my docs"],
    ["file:///tmp/caf%C3%A9", "/tmp/café"],
    // A bare absolute path (off-spec shells).
    ["/home/zeus", "/home/zeus"],
    // The URI-artifact slash is stripped from a windows drive path, with or
    // without a hostname and for a bare drive root…
    ["file:///C:/Users/z/proj", "C:/Users/z/proj"],
    ["file://laptop/C:/Users/z/proj", "C:/Users/z/proj"],
    ["file:///C:", "C:"],
    // …but a drive-letter-shaped segment without a colon is untouched.
    ["file:///C3/users", "/C3/users"],
    // A UNC path with an empty authority keeps its // prefix.
    ["file:////server/share/proj", "//server/share/proj"],
    // No path, a non-file scheme, relative junk, and malformed
    // percent-encoding (rather than mojibake) all yield null.
    ["file://myhost", null],
    ["http://example.com/x", null],
    ["not-a-path", null],
    ["", null],
    ["file:///tmp/%E0%A4%A", null],
  ])("%j → %j", (input, expected) => {
    expect(parseOsc7(input)).toBe(expected);
  });

});
