import { describe, expect, it } from "vitest";

import {
  deriveTitleFromFirstMessage,
  isDefaultWorkspaceTitle,
} from "./derive-title";

describe("deriveTitleFromFirstMessage", () => {
  it("returns null for an empty string", () => {
    expect(deriveTitleFromFirstMessage("")).toBeNull();
  });

  it("returns null for whitespace only", () => {
    expect(deriveTitleFromFirstMessage("   \n\t  ")).toBeNull();
  });

  it("returns a short message as-is", () => {
    expect(deriveTitleFromFirstMessage("hi there")).toBe("hi there");
  });

  it("returns a message of exactly 40 chars as-is", () => {
    const text = "x".repeat(40);
    expect(deriveTitleFromFirstMessage(text)).toBe(text);
    expect(deriveTitleFromFirstMessage(text)).toHaveLength(40);
  });

  it("trims leading and trailing whitespace before anything else", () => {
    expect(deriveTitleFromFirstMessage("  hello  ")).toBe("hello");
  });

  it("trims a long message back to a word boundary within the lookback window (no ellipsis)", () => {
    const text = "Can you help me understand the architecture of my project";
    const result = deriveTitleFromFirstMessage(text);
    expect(result).toBe("Can you help me understand the");
    expect(result!.endsWith("…")).toBe(false);
  });

  it("hard-truncates with an ellipsis when no word boundary sits in the lookback window", () => {
    const text = "a" + " " + "b".repeat(48);
    const result = deriveTitleFromFirstMessage(text);
    expect(result).toMatch(/…$/);
    expect(result!.length).toBeLessThanOrEqual(41);
  });

  it("handles a message of exactly 41 chars by trimming to the lookback word boundary when possible", () => {
    const text = "aaaa bbbbbbbb cccccccc dddddddd eeeeeeee ff";
    const result = deriveTitleFromFirstMessage(text);
    expect(result).toBe("aaaa bbbbbbbb cccccccc dddddddd");
  });

  it("trims trailing whitespace from the word-boundary cut", () => {
    const text = "word1 word2 word3                       suffix-far-away";
    const result = deriveTitleFromFirstMessage(text);
    expect(result!.endsWith(" ")).toBe(false);
  });
});

describe("isDefaultWorkspaceTitle", () => {
  it("matches the backend's `Workspace <n>` default", () => {
    expect(isDefaultWorkspaceTitle("Workspace 1")).toBe(true);
    expect(isDefaultWorkspaceTitle("Workspace 58")).toBe(true);
    expect(isDefaultWorkspaceTitle("  Workspace 58  ")).toBe(true);
  });

  it("treats an absent title as nameable — there is nothing to protect", () => {
    expect(isDefaultWorkspaceTitle(null)).toBe(true);
    expect(isDefaultWorkspaceTitle(undefined)).toBe(true);
    expect(isDefaultWorkspaceTitle("")).toBe(true);
    expect(isDefaultWorkspaceTitle("   ")).toBe(true);
  });

  it("matches the directory-name default", () => {
    expect(isDefaultWorkspaceTitle("codemux", "/home/u/projects/codemux")).toBe(
      true,
    );
    expect(isDefaultWorkspaceTitle("codemux", "/home/u/projects/codemux/")).toBe(
      true,
    );
    expect(
      isDefaultWorkspaceTitle("payments rewrite", "/home/u/projects/codemux"),
    ).toBe(false);
    expect(isDefaultWorkspaceTitle("codemux")).toBe(false);
  });

  it("never claims a user-chosen name as default", () => {
    expect(isDefaultWorkspaceTitle("sidebar-workspace-ordering")).toBe(false);
    expect(isDefaultWorkspaceTitle("Workspace")).toBe(false);
    expect(isDefaultWorkspaceTitle("Workspace 58 (mine)")).toBe(false);
    expect(isDefaultWorkspaceTitle("My Workspace 58")).toBe(false);
    expect(isDefaultWorkspaceTitle("workspace 58")).toBe(false);
    expect(isDefaultWorkspaceTitle("Workspace 58b")).toBe(false);
    expect(
      isDefaultWorkspaceTitle(
        "fix-login-bug",
        "/home/u/projects/codemux",
        "feature/login",
      ),
    ).toBe(false);
  });

  it("treats a worktree workspace still titled by its branch as default", () => {
    expect(
      isDefaultWorkspaceTitle(
        "fix-login-bug",
        "/home/u/projects/codemux",
        "fix-login-bug",
      ),
    ).toBe(true);
    expect(isDefaultWorkspaceTitle("fix-login-bug", null, null)).toBe(false);
  });
});
