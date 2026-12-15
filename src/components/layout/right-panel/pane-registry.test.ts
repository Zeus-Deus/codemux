import { describe, expect, it } from "vitest";

import {
  CONDITIONAL_PANES,
  PANE_REGISTRY,
  docPaneId,
  docPanePath,
  isCorePane,
  isPluginPane,
  paneMeta,
} from "./pane-registry";
import { basename } from "@/lib/path";

describe("pane registry", () => {
  it("declares every pane the deck can host, with unique ids", () => {
    const ids = PANE_REGISTRY.map((meta) => meta.id);
    expect(new Set(ids).size).toBe(ids.length);
    expect(ids).toEqual(expect.arrayContaining(["files", "changes", "review", "tasks"]));
  });

  it("resolves metadata by id, with browser and workflows always available", () => {
    expect(paneMeta("browser")?.label).toBe("Browser");
    expect(paneMeta("workflows")?.label).toBe("Workflows");
    expect(paneMeta("nope" as never)).toBeNull();
    expect([...CONDITIONAL_PANES]).toEqual(["tasks", "subagents", "side-chat", "orchestration"]);
  });
});

describe("doc pane ids", () => {
  it("round-trips a file path through the pane id", () => {
    const id = docPaneId("/p/src/AGENTS.md");
    expect(docPanePath(id)).toBe("/p/src/AGENTS.md");
    expect(isCorePane(id)).toBe(false);
  });

  it("keeps colons inside the path intact", () => {
    const id = docPaneId("/p/weird:name.md");
    expect(docPanePath(id)).toBe("/p/weird:name.md");
  });

  it("treats a fixed id as a core pane with no path", () => {
    expect(docPanePath("changes")).toBeNull();
    expect(isCorePane("changes")).toBe(true);
  });
});

describe("breadcrumb paths", () => {
  it("takes the last segment for a tab label", () => {
    expect(basename("/p/src/lib/utils.ts")).toBe("utils.ts");
    expect(basename("/p/")).toBe("p");
  });
});

describe("plugin pane IDs", () => {
  it("accepts full isolated installation ids without widening renderer plugin ids", () => {
    const installationId = `plugin-${"a".repeat(64)}`;
    const pane = `plugin:@${installationId}:view.inspector` as const;
    expect(isPluginPane(pane)).toBe(true);
    expect(isCorePane(pane)).toBe(false);
    expect(isPluginPane(`plugin:${installationId}:view.inspector`)).toBe(false);
    expect(isPluginPane("plugin:@../escape:view.inspector")).toBe(false);
  });

  it("does not classify plugin panes, empty sentinels or unknown IDs as core", () => {
    expect(isPluginPane("plugin:project-brief:brief")).toBe(true);
    expect(isCorePane("plugin:project-brief:brief")).toBe(false);
    expect(isCorePane("unknown" as never)).toBe(false);
    expect(isPluginPane("plugin:../escape:brief")).toBe(false);
  });
});
