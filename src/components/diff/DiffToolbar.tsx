import { Button } from "@/components/ui/button";
import {
  Columns2,
  AlignJustify,
  ChevronUp,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Target,
  Pencil,
  X,
} from "lucide-react";
import { useDiffStore, type DiffTabState } from "@/stores/diff-store";
import { closeTab } from "@/tauri/commands";
import { openEditorTab } from "@/lib/open-editor-tab";
import type { TabSnapshot } from "@/tauri/types";
import { PanelHeader } from "@/components/ui/panel-header";

interface Props {
  tabId: string;
  workspaceId: string;
  tabs: TabSnapshot[];
  tab: DiffTabState;
  fileCount: number;
  fileIndex: number;
  onPrevHunk: () => void;
  onNextHunk: () => void;
  onPrevFile: () => void;
  onNextFile: () => void;
}

export function DiffToolbar({
  tabId,
  workspaceId,
  tabs,
  tab,
  fileCount,
  fileIndex,
  onPrevHunk,
  onNextHunk,
  onPrevFile,
  onNextFile,
}: Props) {
  const setLayout = useDiffStore((s) => s.setLayout);
  const toggleFocusMode = useDiffStore((s) => s.toggleFocusMode);
  const setSection = useDiffStore((s) => s.setSection);

  const handleClose = () => {
    closeTab(workspaceId, tabId).catch(console.error);
  };

  return (
    <PanelHeader className="gap-0.5 px-2.5">
      {/* File path */}
      <span className="text-label font-mono text-muted-foreground truncate min-w-0">
        {tab.filePath ?? "No file selected"}
      </span>

      {tab.filePath && (
        <Button
          variant="ghost"
          size="icon-xs"
          onClick={() => openEditorTab(workspaceId, tabs, tab.filePath!).catch(console.error)}
          aria-label="Edit file"
          title="Edit file"
        >
          <Pencil className="size-3.5" />
        </Button>
      )}

      <div className="flex-1" />

      {/* Focus mode section selector */}
      {tab.focusMode && (
        <div className="flex items-center gap-0.5 mr-1">
          {(["staged", "unstaged", "against_base", "all"] as const).map((s) => (
            <Button
              key={s}
              size="xs"
              variant="ghost"
              className={tab.section === s ? "bg-sel font-semibold text-foreground" : undefined}
              onClick={() => setSection(tabId, s)}
            >
              {s === "all" ? "All" : s === "against_base" ? (tab.baseBranch ? `vs ${tab.baseBranch}` : "Base") : s.charAt(0).toUpperCase() + s.slice(1)}
            </Button>
          ))}
        </div>
      )}

      {/* Against-base indicator (shown outside focus mode too) */}
      {!tab.focusMode && tab.section === "against_base" && tab.baseBranch && (
        <span className="text-caption text-muted-foreground mr-1">
          vs {tab.baseBranch}
        </span>
      )}

      {/* Layout toggle */}
      <div className="flex items-center">
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Split view"
          aria-pressed={tab.layout === "split"}
          className={tab.layout === "split" ? "bg-sel text-foreground" : undefined}
          onClick={() => setLayout(tabId, "split")}
          title="Split view"
        >
          <Columns2 className="size-3.5" />
        </Button>
        <Button
          size="icon-xs"
          variant="ghost"
          aria-label="Unified view"
          aria-pressed={tab.layout === "unified"}
          className={tab.layout === "unified" ? "bg-sel text-foreground" : undefined}
          onClick={() => setLayout(tabId, "unified")}
          title="Unified view"
        >
          <AlignJustify className="size-3.5" />
        </Button>
      </div>

      <span className="w-1.5" aria-hidden />

      {/* Hunk nav */}
      <Button
        size="icon-xs"
        variant="ghost"
        onClick={onPrevHunk}
        title="Previous change"
      >
        <ChevronUp className="size-3.5" />
      </Button>
      <Button
        size="icon-xs"
        variant="ghost"
        onClick={onNextHunk}
        title="Next change"
      >
        <ChevronDown className="size-3.5" />
      </Button>

      <span className="w-1.5" aria-hidden />

      {/* File nav */}
      <Button
        size="icon-xs"
        variant="ghost"
        onClick={onPrevFile}
        disabled={fileCount <= 1}
        title="Previous file"
      >
        <ChevronLeft className="size-3.5" />
      </Button>
      <span className="text-caption tabular-nums text-subtle-foreground min-w-7 text-center">
        {fileCount > 0 ? `${fileIndex + 1}/${fileCount}` : "0/0"}
      </span>
      <Button
        size="icon-xs"
        variant="ghost"
        onClick={onNextFile}
        disabled={fileCount <= 1}
        title="Next file"
      >
        <ChevronRight className="size-3.5" />
      </Button>

      <span className="w-1.5" aria-hidden />

      {/* Focus mode */}
      <Button
        size="icon-xs"
        variant="ghost"
        aria-label="Focus mode"
        aria-pressed={tab.focusMode}
        className={tab.focusMode ? "bg-sel text-foreground" : undefined}
        onClick={() => toggleFocusMode(tabId)}
        title="Focus mode"
      >
        <Target className="size-3.5" />
      </Button>

      {/* Close */}
      <Button
        size="icon-xs"
        variant="ghost"
        onClick={handleClose}
        title="Close diff"
      >
        <X className="size-3.5" />
      </Button>
    </PanelHeader>
  );
}
