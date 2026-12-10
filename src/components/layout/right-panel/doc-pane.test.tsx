/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

import { useEditorStore } from "@/stores/editor-store";
import type { WorkspaceSnapshot } from "@/tauri/types";

import { DocPane } from "./doc-pane";
import { docEditorTabId } from "./pane-registry";

vi.mock("@/components/editor/EditorPane", async () => {
  const actual = await vi.importActual<typeof import("@/components/editor/EditorPane")>(
    "@/components/editor/EditorPane",
  );
  return {
    ...actual,
    EditorPane: ({ viewMode }: { viewMode?: string }) => (
      <div data-testid="editor-pane" data-view-mode={viewMode} />
    ),
  };
});

vi.mock("@/components/workspace/file-tree-panel", () => ({
  FileTreePanel: () => <div data-testid="file-tree" />,
}));

const WORKSPACE = { workspace_id: "ws-1" } as WorkspaceSnapshot;
const MARKDOWN = "/work/codemux/docs/INDEX.md";
const SOURCE = "/work/codemux/src/lib/types.ts";

function renderPane(filePath: string, raw = false, onRequestRawView = vi.fn()) {
  const result = render(
    <DocPane
      workspace={WORKSPACE}
      filePath={filePath}
      raw={raw}
      wrap
      treeOpen={false}
      onOpenFile={vi.fn()}
      onSearchFiles={vi.fn()}
      onRequestRawView={onRequestRawView}
      treeRefreshKey={0}
    />,
  );
  return { ...result, onRequestRawView };
}

beforeEach(() => useEditorStore.setState({ tabs: {} }));
afterEach(cleanup);

describe("DocPane — source-reference reveals", () => {
  it.each([
    { name: "asks the deck for the source view when a markdown line is requested", path: MARKDOWN, raw: false, consumed: false, calls: 1 },
    { name: "does not replay the request after a remount consumed it", path: MARKDOWN, raw: false, consumed: true, calls: 0 },
    { name: "leaves a non-markdown pane alone — it already renders source", path: SOURCE, raw: false, consumed: false, calls: 0 },
    { name: "leaves a pane the user already switched to source alone", path: MARKDOWN, raw: true, consumed: false, calls: 0 },
  ])("$name", ({ path, raw, consumed, calls }) => {
    const tabId = docEditorTabId(WORKSPACE.workspace_id, path);
    useEditorStore.getState().initTab(tabId, { filePath: path });
    useEditorStore.getState().requestReveal(tabId, 41);
    if (consumed) useEditorStore.getState().clearReveal(tabId, 1);

    const { onRequestRawView, getByTestId } = renderPane(path, raw);
    expect(onRequestRawView).toHaveBeenCalledTimes(calls);
    if (raw) expect(getByTestId("editor-pane")).toHaveAttribute("data-view-mode", "raw");
  });
});
