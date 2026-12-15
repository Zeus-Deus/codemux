import { requestCloseTab } from "@/lib/close-guard";
import { useRef, useState } from "react";
import { flushSync } from "react-dom";

import {
  ContextMenu,
  ContextMenuContent,
  ContextMenuItem,
  ContextMenuSeparator,
  ContextMenuTrigger,
} from "@/components/ui/context-menu";
import { cn } from "@/lib/utils";
import { useEditorStore } from "@/stores/editor-store";
import { renameTab, splitPane } from "@/tauri/commands";
import type { WorkspaceSnapshot } from "@/tauri/types";

interface TabContextMenuProps {
  workspace: WorkspaceSnapshot;
  tabId: string;
  onRename: () => void;
  children: React.ReactNode;
}

export function TabContextMenu({
  workspace,
  tabId,
  onRename,
  children,
}: TabContextMenuProps) {
  const workspaceId = workspace.workspace_id;
  const index = workspace.tabs.findIndex((t) => t.tab_id === tabId);
  const renamePendingRef = useRef(false);

  const closeAll = async (ids: string[]) => {
    for (const id of ids) {
      await requestCloseTab(workspaceId, id).catch(console.error);
    }
  };

  const handleSplit = (direction: "horizontal" | "vertical") => {
    const surface = workspace.surfaces.find(
      (s) => s.surface_id === workspace.active_surface_id,
    );
    if (surface) {
      splitPane(surface.active_pane_id, direction).catch(console.error);
    }
  };

  return (
    <ContextMenu>
      <ContextMenuTrigger asChild>{children}</ContextMenuTrigger>
      <ContextMenuContent
        onCloseAutoFocus={(e) => {
          if (!renamePendingRef.current) return;
          renamePendingRef.current = false;
          e.preventDefault();
          onRename();
        }}
      >
        <ContextMenuItem onSelect={() => void closeAll([tabId])}>
          Close tab
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() =>
            void closeAll(
              workspace.tabs.map((t) => t.tab_id).filter((id) => id !== tabId),
            )
          }
          disabled={workspace.tabs.length <= 1}
        >
          Close other tabs
        </ContextMenuItem>
        <ContextMenuItem
          onSelect={() =>
            void closeAll(
              workspace.tabs
                .slice(index + 1)
                .map((t) => t.tab_id)
                .reverse(),
            )
          }
          disabled={index < 0 || index >= workspace.tabs.length - 1}
        >
          Close tabs to the right
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => handleSplit("horizontal")}>
          Split right
        </ContextMenuItem>
        <ContextMenuItem onSelect={() => handleSplit("vertical")}>
          Split down
        </ContextMenuItem>
        <ContextMenuSeparator />
        <ContextMenuItem onSelect={() => { renamePendingRef.current = true; }}>
          Rename tab
        </ContextMenuItem>
      </ContextMenuContent>
    </ContextMenu>
  );
}

export function useTabRename() {
  const [renaming, setRenaming] = useState(false);
  return {
    renaming,
    start: () => setRenaming(true),
    stop: () => setRenaming(false),
  };
}

interface TabTitleInputProps {
  workspaceId: string;
  tabId: string;
  title: string;
  onDone: () => void;
  className?: string;
}

export function TabTitleInput({
  workspaceId,
  tabId,
  title,
  onDone,
  className,
}: TabTitleInputProps) {
  const [value, setValue] = useState(title);
  const settledRef = useRef(false);

  const finish = (commit: boolean, refocusFrom?: HTMLElement) => {
    if (settledRef.current) return;
    settledRef.current = true;
    const next = value.trim();
    if (commit && next && next !== title) {
      renameTab(workspaceId, tabId, next).catch(console.error);
    }
    if (!refocusFrom) {
      onDone();
      return;
    }
    const tab = refocusFrom.closest<HTMLElement>("[data-tab-id]");
    flushSync(onDone);
    tab?.querySelector<HTMLElement>("button")?.focus();
  };

  return (
    <input
      autoFocus
      data-no-drag
      aria-label="Tab name"
      value={value}
      onChange={(e) => setValue(e.target.value)}
      onFocus={(e) => e.currentTarget.select()}
      onBlur={() => finish(true)}
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.nativeEvent.isComposing) return;
        if (e.key === "Enter") {
          e.preventDefault();
          finish(true, e.currentTarget);
        } else if (e.key === "Escape") {
          e.preventDefault();
          finish(false, e.currentTarget);
        }
      }}
      className={cn(
        "h-5 w-32.5 min-w-0 rounded-sm border border-line-strong bg-popover px-1 text-label text-foreground outline-none focus-visible:ring-2 focus-visible:ring-focus-ring",
        className,
      )}
    />
  );
}

export function EditorDirtyDot({ tabId }: { tabId: string }) {
  const isDirty = useEditorStore((s) => s.getTab(tabId)?.isDirty ?? false);
  if (!isDirty) return null;
  return (
    <span
      className="size-1.5 shrink-0 rounded-full bg-foreground/50"
      title="Unsaved changes"
      aria-label="Unsaved changes"
      role="img"
    />
  );
}

export function middleClickCloseProps(onClose: () => void) {
  return {
    onMouseDown: (e: React.MouseEvent) => {
      if (e.button === 1) e.preventDefault();
    },
    onAuxClick: (e: React.MouseEvent) => {
      if (e.button !== 1) return;
      e.preventDefault();
      onClose();
    },
  };
}
