import { useEffect, useMemo, useState, memo } from "react";
import { Settings, Plus } from "lucide-react";
import {
  DndContext,
  PointerSensor,
  KeyboardSensor,
  useSensor,
  useSensors,
  closestCenter,
  type DragEndEvent,
} from "@dnd-kit/core";
import {
  SortableContext,
  arrayMove,
  horizontalListSortingStrategy,
  sortableKeyboardCoordinates,
  useSortable,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuCheckboxItem,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import { Button } from "@/components/ui/button";
import { PresetIcon } from "@/components/icons/preset-icon";
import { RunButton } from "./run-button";
import { cn } from "@/lib/utils";
import { useHorizontalWheelScroll } from "@/lib/wheel";
import { launchDraftWithPreset } from "@/lib/agent-chat/draft-preset-launch";
import { draftHostId } from "@/lib/agent-chat/materialize";
import {
  useChatDraftStore,
  type DraftId,
} from "@/stores/chat-draft-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { partialPresetStatusMessage } from "@/lib/confirmed-preset-tabs";
import { useUIStore } from "@/stores/ui-store";
import {
  applyPreset,
  activateTab,
  activateWorkspace,
  getPresets,
  reorderPresets,
  setPresetBarVisible,
} from "@/tauri/commands";
import { launchAgentChatPane } from "@/lib/agent-chat/launch-pane";
import { onPresetsChanged } from "@/tauri/events";
import type {
  LaunchMode,
  PresetStoreSnapshot,
  TerminalPreset,
} from "@/tauri/types";
import { toast } from "@/lib/toast";
import { PanelHeader } from "@/components/ui/panel-header";

function getTargetIndexForPinnedReorder(args: {
  presets: TerminalPreset[];
  pinnedPresetIds: string[];
  presetId: string;
  targetPinnedIndex: number;
}): number | null {
  const { presets, pinnedPresetIds, presetId, targetPinnedIndex } = args;
  const currentIndex = presets.findIndex((p) => p.id === presetId);
  if (currentIndex < 0) return null;

  const previousPinnedId =
    targetPinnedIndex > 0 ? pinnedPresetIds[targetPinnedIndex - 1] : undefined;
  const nextPinnedId =
    targetPinnedIndex < pinnedPresetIds.length - 1
      ? pinnedPresetIds[targetPinnedIndex + 1]
      : undefined;

  if (nextPinnedId !== undefined) {
    const nextIndex = presets.findIndex((p) => p.id === nextPinnedId);
    if (nextIndex < 0) return null;
    return currentIndex < nextIndex ? nextIndex - 1 : nextIndex;
  }

  if (previousPinnedId !== undefined) {
    const previousIndex = presets.findIndex((p) => p.id === previousPinnedId);
    if (previousIndex < 0) return null;
    const adjustedPrev =
      currentIndex < previousIndex ? previousIndex - 1 : previousIndex;
    return adjustedPrev + 1;
  }

  return currentIndex;
}

interface PresetBarProps {
  workspaceId: string | null;
  draftId?: DraftId;
  disabled?: boolean;
}

function PresetBarImpl({
  workspaceId,
  draftId,
  disabled = false,
}: PresetBarProps) {
  const [presetStore, setPresetStore] = useState<PresetStoreSnapshot | null>(null);
  const enableAgentChat = useFeatureFlags((s) => s.enableAgentChat);

  useEffect(() => {
    getPresets().then((s) => setPresetStore(s)).catch(console.error);
    const unlisten = onPresetsChanged((snapshot) => setPresetStore(snapshot));
    return () => {
      unlisten.then((fn) => fn());
    };
  }, []);

  // Read the active draft so we can (a) gate CLI presets on Home
  // drafts (Task 7b) and (b) materialise via a preset click. Zustand
  // returns `null` when draftId is omitted, so this is a no-op on
  // workspace surfaces.
  const activeDraft = useChatDraftStore((s) =>
    draftId ? s.draftsById[draftId] ?? null : null,
  );

  const [localPinnedOrder, setLocalPinnedOrder] = useState<string[]>([]);

  const serverPinnedIds = useMemo(
    () =>
      (presetStore?.presets ?? [])
        .filter((p) => p.pinned && p.kind !== "chat_agent")
        .map((p) => p.id),
    [presetStore],
  );

  useEffect(() => {
    setLocalPinnedOrder((current) => {
      if (
        current.length === serverPinnedIds.length &&
        current.every((id, i) => id === serverPinnedIds[i])
      ) {
        return current;
      }
      return serverPinnedIds;
    });
  }, [serverPinnedIds]);

  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  // Pan the bar with a plain vertical wheel when many pinned presets
  // overflow a narrow window (`overflow-x: auto` ignores a vertical wheel
  // on its own — verified on the WebKit webview, where it moved
  // `scrollLeft` by 0). Native listener, so the gesture can be consumed
  // instead of also scrolling an ancestor. See `@/lib/wheel`.
  const scrollerRef = useHorizontalWheelScroll<HTMLDivElement>();

  if (!presetStore || !presetStore.bar_visible) return null;

  const allPresets = enableAgentChat
    ? presetStore.presets
    : presetStore.presets.filter((p) => p.kind !== "chat_agent");
  const presetById = new Map(allPresets.map((p) => [p.id, p]));

  const fixedChatPresets = allPresets.filter(
    (p) => p.pinned && p.kind === "chat_agent",
  );

  const pinnedPresets: TerminalPreset[] = [];
  const seen = new Set<string>();
  for (const id of localPinnedOrder) {
    const p = presetById.get(id);
    if (p && p.pinned && p.kind !== "chat_agent") {
      pinnedPresets.push(p);
      seen.add(id);
    }
  }
  for (const p of allPresets) {
    if (p.pinned && p.kind !== "chat_agent" && !seen.has(p.id)) {
      pinnedPresets.push(p);
    }
  }

  const inDraftMode = draftId != null;
  const isHomeDraft = inDraftMode && activeDraft?.target.kind === "home";
  const isDeviceDraft =
    inDraftMode && activeDraft != null && draftHostId(activeDraft) !== null;

  if (isHomeDraft) return null;

  function isPresetDisabled(preset: TerminalPreset): boolean {
    if (disabled) return true;
    if (isDeviceDraft && preset.kind !== "chat_agent") return true;
    if (isHomeDraft) return true;
    return false;
  }

  function presetDisabledTooltip(preset: TerminalPreset): string | null {
    if (disabled) return null;
    if (isDeviceDraft && preset.kind !== "chat_agent") {
      return "Terminal presets can't run on a device yet.";
    }
    if (isHomeDraft) {
      if (preset.kind === "chat_agent") {
        return "You're already in a chat — pick a project to add another.";
      }
      return "Select a project first to launch CLI agents.";
    }
    return null;
  }

  const handleLaunchWorkspace = (preset: TerminalPreset, e: React.MouseEvent) => {
    if (!workspaceId) return;
    if (preset.kind === "chat_agent") {
      const launchMode: LaunchMode = e.shiftKey ? "split_pane" : "new_tab";
      void launchChatAgentOnWorkspace(preset, workspaceId, launchMode).catch((err) => {
        const message =
          typeof err === "string"
            ? err
            : err instanceof Error
              ? err.message
              : String(err);
        toast.error(`${preset.name}: ${message}`);
        console.error("[preset-bar] chat_agent launch failed:", err);
      });
      return;
    }

    const mode = e.shiftKey ? ("split_pane" as const) : undefined;
    const modelSelection = preset.launch_config?.model_selection ?? null;
    applyPreset(workspaceId, preset.id, mode, null, modelSelection).catch((err) => {
      const message =
        typeof err === "string"
          ? err
          : err instanceof Error
            ? err.message
            : String(err);
      toast.error(`${preset.name}: ${message}`);
      console.error("[preset-bar] applyPreset failed:", err);
    });
  };

  const handleLaunchDraft = (preset: TerminalPreset) => {
    if (!draftId) return;
    // Shared with the GUI-chrome DraftAgentLauncher — reads fresh
    // draft state at click time (same-tick composer keystrokes are
    // captured as the initial prompt), materialises, then runs the
    // same transition cleanup DraftChatSurface uses on submit.
    void launchDraftWithPreset(draftId, preset).then((result) => {
      if (!result.success) {
        toast.error(`${preset.name}: ${result.error ?? "Send failed"}`);
      } else if (result.partialPreset) {
        const partial = result.partialPreset;
        const confirmedTabId = partial.confirmedTabId;
        toast.warning(
          `${partialPresetStatusMessage(preset.name, partial, { tabId: confirmedTabId, openTabCount: partial.openTabCount })}${result.manualPromptRequired || result.retainedDraft ? " The prompt remains in Drafts." : ""}`,
          confirmedTabId ? {
            action: {
              label: "Open terminal",
              onClick: () => {
                void activateWorkspace(result.workspaceId)
                  .then(() => activateTab(result.workspaceId, confirmedTabId))
                  .catch((error) => toast.failure("Couldn't open terminal tab", error));
              },
            },
          } : undefined,
        );
      } else if (result.manualPromptRequired) {
        toast.info(`${preset.name} launch command reached a terminal. Your prompt is saved in Drafts; paste it only when the agent's input is visible.`);
      }
    });
  };

  const handleLaunch = (preset: TerminalPreset, e: React.MouseEvent) => {
    if (isPresetDisabled(preset)) return;
    if (inDraftMode) {
      handleLaunchDraft(preset);
    } else {
      handleLaunchWorkspace(preset, e);
    }
  };

  const handleToggleBar = (checked: boolean) => {
    setPresetBarVisible(checked).catch(console.error);
  };

  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;

    const activeId = String(active.id);
    const overId = String(over.id);
    const oldIndex = localPinnedOrder.indexOf(activeId);
    const newIndex = localPinnedOrder.indexOf(overId);
    if (oldIndex < 0 || newIndex < 0) return;

    const nextOrder = arrayMove(localPinnedOrder, oldIndex, newIndex);
    setLocalPinnedOrder(nextOrder);

    if (!presetStore) return;
    const targetIndex = getTargetIndexForPinnedReorder({
      presets: presetStore.presets,
      pinnedPresetIds: nextOrder,
      presetId: activeId,
      targetPinnedIndex: newIndex,
    });
    if (targetIndex === null) return;

    reorderPresets(activeId, targetIndex).catch((err) => {
      console.error("[preset-bar] reorderPresets failed:", err);
      setLocalPinnedOrder(serverPinnedIds);
    });
  };

  const setShowSettings = useUIStore.getState().setShowSettings;
  const requestNewPreset = useUIStore.getState().requestNewPreset;

  return (
    <PanelHeader
      ref={scrollerRef}
      className="no-scrollbar bg-background px-2 gap-0.5 overflow-x-auto"
    >
      <DropdownMenu>
        <DropdownMenuTrigger asChild>
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Preset settings"
          >
            <Settings className="size-3.5" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent align="start" className="w-52">
          <DropdownMenuCheckboxItem
            checked={presetStore.bar_visible}
            onCheckedChange={handleToggleBar}
          >
            Show preset bar
          </DropdownMenuCheckboxItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => requestNewPreset()}>
            <Plus className="size-3.5" />
            <span>New preset</span>
          </DropdownMenuItem>
          <DropdownMenuItem onClick={() => setShowSettings(true, "presets")}>
            <Settings className="size-3.5" />
            <span>Manage presets</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>

      <span aria-hidden className="w-1.5 shrink-0" />

      {fixedChatPresets.map((preset) => {
        const buttonDisabled = isPresetDisabled(preset);
        const tooltip =
          presetDisabledTooltip(preset) ??
          (inDraftMode ? null : "Shift+click to split");
        return (
          <div key={preset.id} className="shrink-0">
            <PresetButton
              preset={preset}
              disabled={buttonDisabled}
              tooltip={tooltip}
              onClick={(e) => handleLaunch(preset, e)}
            />
          </div>
        );
      })}

      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={handleDragEnd}
      >
        <SortableContext
          items={pinnedPresets.map((p) => p.id)}
          strategy={horizontalListSortingStrategy}
        >
          {pinnedPresets.map((preset) => {
            const buttonDisabled = isPresetDisabled(preset);
            const tooltip =
              presetDisabledTooltip(preset) ??
              (inDraftMode ? null : "Shift+click to split");
            return (
              <SortablePresetButton
                key={preset.id}
                preset={preset}
                disabled={buttonDisabled}
                tooltip={tooltip}
                onClick={(e) => handleLaunch(preset, e)}
              />
            );
          })}
        </SortableContext>
      </DndContext>

      <div className="flex-1 min-w-0" />

      {workspaceId && (
        <>
          <RunButton workspaceId={workspaceId} />
        </>
      )}
    </PanelHeader>
  );
}

interface SortablePresetButtonProps {
  preset: TerminalPreset;
  disabled: boolean;
  tooltip: string | null;
  onClick: (e: React.MouseEvent) => void;
}

function PresetButton({
  preset,
  disabled,
  tooltip,
  onClick,
}: {
  preset: TerminalPreset;
  disabled: boolean;
  tooltip: string | null;
  onClick: (e: React.MouseEvent) => void;
}) {
  const button = (
    <Button
      variant="ghost"
      size="xs"
      className={cn(
        "gap-1.5 shrink-0",
        disabled && "cursor-not-allowed",
      )}
      disabled={disabled}
      aria-disabled={disabled}
      onClick={onClick}
    >
      <PresetIcon icon={preset.icon} className="size-3.5" />
      <span className="truncate max-w-30">{preset.name}</span>
    </Button>
  );

  if (!tooltip) return button;

  return (
    <Tooltip>
      <TooltipTrigger asChild>
        {disabled ? <span className="inline-flex">{button}</span> : button}
      </TooltipTrigger>
      <TooltipContent side="bottom">
        {tooltip}
      </TooltipContent>
    </Tooltip>
  );
}

function SortablePresetButton({
  preset,
  disabled,
  tooltip,
  onClick,
}: SortablePresetButtonProps) {
  const {
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: preset.id });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.4 : undefined,
  };

  const inner = (
    <PresetButton
      preset={preset}
      disabled={disabled}
      tooltip={tooltip}
      onClick={onClick}
    />
  );

  return (
    <div
      ref={setNodeRef}
      style={style}
      {...listeners}
      role={undefined}
      tabIndex={-1}
      className="shrink-0 touch-none"
    >
      {inner}
    </div>
  );
}

async function launchChatAgentOnWorkspace(
  _preset: TerminalPreset,
  workspaceId: string,
  launchMode: LaunchMode,
): Promise<void> {
  await launchAgentChatPane(workspaceId, null, null, launchMode);
}

export const PresetBar = memo(PresetBarImpl);
PresetBar.displayName = "PresetBar";
