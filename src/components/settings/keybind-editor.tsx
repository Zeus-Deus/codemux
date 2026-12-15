import { useState, useEffect, useCallback, useRef } from "react";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { Input } from "@/components/ui/input";
import { Button } from "@/components/ui/button";
import { Ban, RotateCcw, ChevronDown, Search } from "lucide-react";
import { Kbd } from "@/components/ui/kbd";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { cn } from "@/lib/utils";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  allKeybindEntries,
  KEYBIND_CATEGORIES,
  CATEGORY_LABELS,
  getNativeEntryForCombo,
  type KeybindCategory,
} from "@/lib/keybind-registry";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { normalizeKeyCombo, isModifierOnly } from "@/lib/keybind-utils";
import { useResolvedKeybinds, type ResolvedEntry } from "@/hooks/use-resolved-keybinds";
import { setKeybindRecordingMode } from "@/hooks/use-keyboard-shortcuts";
import { SectionHeader } from "./settings-primitives";
import {
  useSyncedSettingsStore,
  selectKeyboardShortcuts,
} from "@/stores/synced-settings-store";
import { eyebrowVariants } from "@/components/ui/eyebrow";

/** How long to wait for a keypress before showing the timeout hint */
const RECORDING_TIMEOUT_MS = 4000;

/** Shortcuts that should warn when being unbound via conflict override */
const CRITICAL_IDS = new Set(["commandPalette", "openSettings", "closeOverlay"]);

interface PendingConflict {
  combo: string;
  targetId: string;
  conflictIds: string[];
  /** Owned by a native shortcut: can't be overridden, only cancelled. */
  reserved?: boolean;
}

export function KeybindEditor() {
  const mobile = useMobileLayout();
  const [search, setSearch] = useState("");
  const [recordingId, setRecordingId] = useState<string | null>(null);
  const [recordingTimedOut, setRecordingTimedOut] = useState(false);
  const [pendingConflict, setPendingConflict] = useState<PendingConflict | null>(null);

  const { keybindMap, reverseMap } = useResolvedKeybinds();
  const overrides = useSyncedSettingsStore(selectKeyboardShortcuts);
  const updateSetting = useSyncedSettingsStore((s) => s.updateSetting);
  const hasAnyOverrides = Object.keys(overrides).length > 0;

  /** Read the latest overrides from the store (avoids stale closures). */
  const freshOverrides = () =>
    useSyncedSettingsStore.getState().settings.keyboard.shortcuts;

  const saveOverride = useCallback(
    (id: string, combo: string) => {
      const next = { ...freshOverrides(), [id]: combo };
      updateSetting("keyboard", "shortcuts", next).catch(console.error);
    },
    [updateSetting],
  );

  const removeOverride = useCallback(
    (id: string) => {
      const next = { ...freshOverrides() };
      delete next[id];
      updateSetting("keyboard", "shortcuts", next).catch(console.error);
    },
    [updateSetting],
  );

  const resetAll = useCallback(() => {
    updateSetting("keyboard", "shortcuts", {}).catch(console.error);
  }, [updateSetting]);

  // ── Recording mode key capture ──
  useEffect(() => {
    if (!recordingId) return;
    setKeybindRecordingMode(true);
    setRecordingTimedOut(false);

    const timeout = setTimeout(() => setRecordingTimedOut(true), RECORDING_TIMEOUT_MS);

    const handler = (e: KeyboardEvent) => {
      // Text entry in a search field must never become a global shortcut.
      if (e.target instanceof HTMLInputElement || e.target instanceof HTMLTextAreaElement) {
        setRecordingId(null);
        setPendingConflict(null);
        return;
      }
      e.preventDefault();
      e.stopImmediatePropagation();

      if (isModifierOnly(e)) return;

      // Escape cancels recording
      if (e.key === "Escape") {
        setRecordingId(null);
        setPendingConflict(null);
        return;
      }

      const combo = normalizeKeyCombo(e);
      if (!combo) return;

      // The desktop app consumes native shortcuts before the page sees them,
      // so an action bound to one would never fire.
      const native = getNativeEntryForCombo(combo);
      if (native) {
        setPendingConflict({ combo, targetId: recordingId, conflictIds: [native.id], reserved: true });
        return;
      }

      // Check for conflicts
      const existing = reverseMap.get(combo);
      const conflictIds = existing?.filter((id) => id !== recordingId) ?? [];
      if (conflictIds.length > 0) {
        setPendingConflict({ combo, targetId: recordingId, conflictIds });
      } else {
        saveOverride(recordingId, combo);
        setRecordingId(null);
      }
    };

    window.addEventListener("keydown", handler, { capture: true });
    return () => {
      clearTimeout(timeout);
      window.removeEventListener("keydown", handler, { capture: true });
      setKeybindRecordingMode(false);
    };
  }, [recordingId, reverseMap, saveOverride]);

  const confirmConflict = useCallback(() => {
    if (!pendingConflict || pendingConflict.reserved) return;
    const next = { ...freshOverrides() };
    for (const id of pendingConflict.conflictIds) {
      next[id] = "";
    }
    next[pendingConflict.targetId] = pendingConflict.combo;
    updateSetting("keyboard", "shortcuts", next).catch(console.error);
    setRecordingId(null);
    setPendingConflict(null);
  }, [pendingConflict, updateSetting]);

  const cancelConflict = useCallback(() => {
    setPendingConflict(null);
    setRecordingId(null);
  }, []);

  // Filter by search query. Native shortcuts belong to the desktop window, so
  // a browser on another device doesn't list them.
  const lowerSearch = search.toLowerCase();
  const remote = isRemoteClient();
  const filteredEntries = (category: KeybindCategory) =>
    allKeybindEntries().filter(
      (e) =>
        e.category === category &&
        !(remote && e.native) &&
        (lowerSearch === "" ||
          e.label.toLowerCase().includes(lowerSearch) ||
          e.defaultKeys.toLowerCase().includes(lowerSearch) ||
          (keybindMap.get(e.id)?.activeKeys ?? "").toLowerCase().includes(lowerSearch)),
    );

  return (
    <div data-keybind-editor>
      <SectionHeader
        title="Keyboard shortcuts"
        description={mobile
          ? "Tap a shortcut, then press the new keys on a hardware keyboard."
          : "Click a shortcut to rebind it. Press Escape to cancel."}
        className="mb-0"
      />

      <div data-mobile-search-header className="sticky top-0 z-10 flex items-center gap-3 bg-background pt-3.5 pb-2">
        <div className="relative min-w-0 flex-1">
          <Search className="pointer-events-none absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-subtle-foreground" />
          <Input
            aria-label="Search shortcuts"
            placeholder="Search shortcuts…"
            onFocus={cancelConflict}
            autoCapitalize="none"
            autoCorrect="off"
            spellCheck={false}
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            className="pl-8"
          />
        </div>
        {hasAnyOverrides && (
          <Button variant="outline" size="sm" onClick={resetAll}>
            <RotateCcw className="size-3.5" />
            Reset all
          </Button>
        )}
      </div>

      <div className="space-y-4 pt-2">
        {KEYBIND_CATEGORIES.map((cat) => {
          const entries = filteredEntries(cat);
          if (entries.length === 0) return null;
          return (
            <CategoryGroup key={cat} category={cat}>
              {entries.map((entry) => {
                const resolved = keybindMap.get(entry.id);
                if (!resolved) return null;
                return (
                  <KeybindRow
                    key={entry.id}
                    entry={resolved}
                    mobile={mobile}
                    isRecording={recordingId === entry.id}
                    recordingTimedOut={recordingId === entry.id && recordingTimedOut}
                    pendingConflict={
                      pendingConflict?.targetId === entry.id
                        ? pendingConflict
                        : null
                    }
                    keybindMap={keybindMap}
                    onStartRecording={() => {
                      setPendingConflict(null);
                      setRecordingId(entry.id);
                    }}
                    onReset={() => removeOverride(entry.id)}
                    onConfirmConflict={confirmConflict}
                    onCancelConflict={cancelConflict}
                  />
                );
              })}
            </CategoryGroup>
          );
        })}
      </div>
    </div>
  );
}

function CategoryGroup({
  category,
  children,
}: {
  category: KeybindCategory;
  children: React.ReactNode;
}) {
  return (
    <Collapsible defaultOpen>
      <CollapsibleTrigger className={cn(
          eyebrowVariants(),
          "group flex h-6.5 items-center gap-1.5 rounded-sm transition-colors duration-100 hover:text-foreground",
        )}>
        <ChevronDown className="size-3 transition-transform duration-150 group-data-[state=closed]:-rotate-90" />
        {CATEGORY_LABELS[category]}
      </CollapsibleTrigger>
      <CollapsibleContent>
        <div>{children}</div>
      </CollapsibleContent>
    </Collapsible>
  );
}

function KeybindRow({
  entry,
  mobile,
  isRecording,
  recordingTimedOut,
  pendingConflict,
  keybindMap,
  onStartRecording,
  onReset,
  onConfirmConflict,
  onCancelConflict,
}: {
  entry: ResolvedEntry;
  mobile: boolean;
  isRecording: boolean;
  recordingTimedOut: boolean;
  pendingConflict: PendingConflict | null;
  keybindMap: Map<string, ResolvedEntry>;
  onStartRecording: () => void;
  onReset: () => void;
  onConfirmConflict: () => void;
  onCancelConflict: () => void;
}) {
  const badgeRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (isRecording && badgeRef.current) {
      badgeRef.current.focus();
    }
  }, [isRecording]);

  const activeKeys = entry.activeKeys;
  const isUnbound = activeKeys === "";

  return (
    <div data-keybind-row className="group/kb flex min-h-7.5 items-start justify-between gap-3 py-0.5">
      <div className="min-w-0 flex-1 py-0.5">
        <span className="text-body-sm leading-5.5 text-foreground">{entry.label}</span>
        {entry.description && (
          <p className="max-w-prose text-label leading-relaxed text-subtle-foreground">
            {entry.description}
          </p>
        )}

        {mobile && isRecording && !pendingConflict && !recordingTimedOut && (
          <p role="status" className="text-label text-muted-foreground">Press keys…</p>
        )}
        {/* Recording timeout hint */}
        {isRecording && recordingTimedOut && !pendingConflict && (
          <p className="mt-1 max-w-prose text-label leading-relaxed text-muted-foreground">
            Some shortcuts (e.g. Ctrl+W, Ctrl+T) are captured by the system and
            can’t be recorded.{!mobile && " Press Escape to cancel."}
          </p>
        )}

        {/* A native shortcut owns this combo: nothing to override. */}
        {pendingConflict?.reserved && (() => {
          const owner = keybindMap.get(pendingConflict.conflictIds[0]);
          return (
          <div className="mt-1.5 flex flex-wrap items-center gap-x-3 gap-y-1">
            <span className="flex items-center gap-1.5 text-body-sm text-muted-foreground">
              <Ban aria-hidden className="size-3.5 shrink-0" />
              <span>
                <span className="font-mono text-label text-foreground">{owner?.activeKeys ?? pendingConflict.combo}</span>{" "}
                is reserved for{" "}
                <span className="font-semibold text-foreground">{owner?.label ?? pendingConflict.conflictIds[0]}</span>
              </span>
            </span>
            <span className="flex items-center gap-1">
              <Button variant="ghost" size="xs" onClick={onCancelConflict}>
                Cancel
              </Button>
              <Kbd>Esc</Kbd>
            </span>
          </div>
          );
        })()}

        {/* Conflict warning */}
        {pendingConflict && !pendingConflict.reserved && (() => {
          const affectsCritical = pendingConflict.conflictIds.some((id) => CRITICAL_IDS.has(id));
          return (
            <div className="mt-1.5 space-y-1">
              <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
                <span className="flex items-center gap-1.5 text-body-sm text-foreground">
                  <StatusSymbol status="needs-you" size="sm" labelled={false} />
                  <span>
                    Already used by{" "}
                    <span className="font-semibold">
                      {pendingConflict.conflictIds
                        .map((id) => keybindMap.get(id)?.label ?? id)
                        .join(", ")}
                    </span>
                  </span>
                </span>
                <span className="flex items-center gap-1">
                  <Button
                    variant="outline"
                    size="xs"
                    onClick={onConfirmConflict}
                  >
                    Override
                  </Button>
                  <Button
                    variant="ghost"
                    size="xs"
                    onClick={onCancelConflict}
                  >
                    Cancel
                  </Button>
                  <Kbd>Esc</Kbd>
                </span>
              </div>
              {affectsCritical && (
                <p className="text-label text-muted-foreground">
                  This will unbind a navigation shortcut. You can always reach settings from the menu.
                </p>
              )}
            </div>
          );
        })()}
      </div>

      {/* A key's own padding hangs past the column, so its text lines up
          with the right edge of the controls above. The recording box is
          drawn, so it stays inside. */}
      <div className={cn("flex shrink-0 items-center gap-1", !isRecording && "-mr-2")}>
        {/* Reset button (only for customized bindings) */}
        {entry.isCustom && !isRecording && (
          <button
            type="button"
            onClick={onReset}
            aria-label={`Reset ${entry.label} to default`}
            className="flex size-6.5 items-center justify-center rounded-sm text-subtle-foreground opacity-0 transition-[opacity,color,background-color] duration-100 group-focus-within/kb:opacity-100 group-hover/kb:opacity-100 hover:bg-sel hover:text-foreground"
            title="Reset to default"
          >
            <RotateCcw className="size-3" />
          </button>
        )}

        {/* Key combo. Native shortcuts are fixed, so theirs is inert. */}
        {mobile && pendingConflict ? null : entry.native ? (
          <span
            title="Handled by the desktop app, so it works even when the interface is frozen. Can't be changed."
            className="inline-flex h-6.5 cursor-default items-center gap-3 px-2 font-mono text-label text-muted-foreground"
          >
            <span className="font-sans text-caption text-subtle-foreground">Can't be changed</span>
            {activeKeys}
          </span>
        ) : (
          <button
            ref={badgeRef}
            type="button"
            onClick={isRecording ? (mobile ? onCancelConflict : undefined) : onStartRecording}
            title={isRecording ? undefined : `Rebind ${entry.label}`}
            className={cn(
              "inline-flex h-6.5 items-center justify-center rounded-sm px-2 font-mono text-label transition-[color,background-color,box-shadow] duration-100",
              isRecording
                ? "cursor-default bg-popover font-sans text-body-sm font-medium text-foreground shadow-[inset_0_0_0_1px_var(--color-line-strong)]"
                : isUnbound
                  ? "cursor-pointer text-subtle-foreground hover:bg-sel"
                  : entry.isCustom
                    ? "cursor-pointer font-semibold text-foreground hover:bg-sel"
                    : "cursor-pointer text-muted-foreground hover:bg-sel hover:text-foreground",
            )}
          >
            {mobile && isRecording ? "Cancel" : isRecording
              ? recordingTimedOut
                ? "Not captured"
                : "Press keys\u2026"
              : isUnbound
                ? "\u2014"
                : activeKeys}
          </button>
        )}
      </div>
    </div>
  );
}
