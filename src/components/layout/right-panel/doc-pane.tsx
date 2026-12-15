import { useEffect, useRef, type Ref } from "react";
import { Search } from "lucide-react";

import { EditorPane, isMarkdownFile, type EditorPaneHandle } from "@/components/editor/EditorPane";
import { FileTreePanel } from "@/components/workspace/file-tree-panel";
import { useEditorStore } from "@/stores/editor-store";
import type { WorkspaceSnapshot } from "@/tauri/types";
import { docEditorTabId } from "./pane-registry";

export function DocPane({
  ref,
  workspace,
  filePath,
  raw,
  wrap,
  treeOpen,
  onOpenFile,
  onSearchFiles,
  onRequestRawView,
  treeRefreshKey,
}: {
  ref?: Ref<EditorPaneHandle>;
  workspace: WorkspaceSnapshot;
  filePath: string;
  raw: boolean;
  wrap: boolean;
  treeOpen: boolean;
  onOpenFile: (filePath: string) => void;
  onSearchFiles: () => void;
  onRequestRawView?: () => void;
  treeRefreshKey: number;
}) {
  const tabId = docEditorTabId(workspace.workspace_id, filePath);
  const storedPath = useEditorStore((s) => s.tabs[tabId]?.filePath ?? null);
  const revealNonce = useEditorStore((s) => s.tabs[tabId]?.revealRequest?.nonce);

  useEffect(() => {
    if (storedPath !== filePath) {
      useEditorStore.getState().initTab(tabId, { filePath });
    }
  }, [tabId, filePath, storedPath]);

  const revealedNonceRef = useRef<number | undefined>(undefined);
  useEffect(() => {
    if (revealNonce == null || revealNonce === revealedNonceRef.current) return;
    revealedNonceRef.current = revealNonce;
    if (!raw && isMarkdownFile(filePath)) onRequestRawView?.();
  }, [filePath, onRequestRawView, raw, revealNonce]);

  return (
    <div className="relative flex h-full min-h-0">
      <div className="min-w-0 flex-1">
        {/* A restored tab can precede its editor state. Mount CodeMirror
            once its container exists, with a fresh error state per file. */}
        {storedPath === filePath && (
          <EditorPane
            key={tabId}
            ref={ref}
            tabId={tabId}
            embedded
            viewMode={raw ? "raw" : "rendered"}
            wrap={wrap}
          />
        )}
      </div>
      {treeOpen && (
        <div
          data-testid="doc-pane-tree"
          className="absolute top-0 right-2.5 z-20 flex max-h-[min(420px,75%)] w-[260px] max-w-[calc(100%-20px)] flex-col overflow-hidden rounded-lg bg-popover p-1.5 shadow-float"
        >
          <button
            type="button"
            onClick={onSearchFiles}
            className="flex h-7.5 shrink-0 items-center gap-2 rounded-sm px-2 text-body-sm text-subtle-foreground transition-colors duration-100 hover:bg-sel hover:text-muted-foreground"
          >
            <Search className="size-3.5" aria-hidden />
            Search files
          </button>
          <div className="-mx-1.5 min-h-0 flex-1">
            <FileTreePanel
              workspace={workspace}
              onOpenFile={onOpenFile}
              refreshKey={treeRefreshKey}
              selectedPath={filePath}
            />
          </div>
        </div>
      )}
    </div>
  );
}
