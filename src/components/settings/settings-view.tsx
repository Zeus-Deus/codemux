import { Kbd } from "@/components/ui/kbd";
import { MobileSheetContent } from "@/components/mobile/mobile-sheet";
import { MobileKeyboardDismiss } from "@/components/mobile/mobile-keyboard-dismiss";
import { MobileInstall } from "@/components/mobile/mobile-install";
import { useChatGptStore } from "@/stores/chatgpt-store";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useRemoteConnectionStore } from "@/remote/remote-connection-store";
import { RemoteConnectionBanner } from "@/components/remote/remote-connection-indicator";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { PluginSettingsPageView, PluginsSettings, usePluginSettingsPages } from "./plugins-settings";
import { Slot } from "@/contrib/react/slot";
import { APPEARANCE_EXTRA_AREA } from "@/sdk/areas";
import { ProvidersSection } from "./providers-section";
import { useState, useEffect, useLayoutEffect, useCallback, useMemo, useRef } from "react";
import { cn } from "@/lib/utils";
import { formatBytes } from "@/lib/format-bytes";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { WindowChrome, WindowControls } from "@/components/layout/window-chrome";
import { TitlebarActions } from "@/contrib/react/titlebar-actions";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { ScrollArea } from "@/components/ui/scroll-area";
import { basename } from "@/lib/path";
import { toast } from "@/lib/toast";
import { useConfirm } from "@/components/ui/confirm-dialog";
import {
  Sheet,
  SheetContent,
  SheetTrigger,
  SheetHeader,
  SheetTitle,
  SheetDescription,
  SheetFooter,
} from "@/components/ui/sheet";
import { Slider } from "@/components/ui/slider";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  ArrowLeft,
  Search,
  Check,
  FolderOpen,
  Trash2,
  X,
  Plus,
  LogOut,
  Sparkles,
} from "lucide-react";
import { useUIStore } from "@/stores/ui-store";
import {
  groupWorkspacesByProject,
  selectActiveWorkspaceId,
  useAppStore,
} from "@/stores/app-store";
import { openProjectFlow } from "@/hooks/use-project-actions";
import { useAuthStore } from "@/stores/auth-store";
import {
  useSyncedSettingsStore,
  selectTerminalCursorStyle,
  selectDefaultEditor,
  selectDefaultBaseBranch,
  selectBrowserDefaultViewport,
} from "@/stores/synced-settings-store";
import {
  useSettingsStore,
  selectTerminalColorTheme,
  selectDensity,
  selectChatCodeWrap,
  selectReduceMotion,
  SETTINGS_DEFAULTS,
  selectSidebarShowGitStats,
  selectAutoResumeUsageLimit,
  selectAutoResumeAfterRestart,
  selectContinueWhenContextFull,
  selectCrossProviderDelegation,
  selectNewChatCheckout,
  selectDiffLayoutPreference,
  selectHideWhitespacePreference,
  selectDiffFileState,
  selectTimeFormat,
  type AppearanceDensity,
  type AutoSettleDays,
  type DiffFileState,
  type DiffLayoutPreference,
  type NewChatCheckout,
  type TimeFormat,
} from "@/stores/settings-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { ThemeSettings } from "./theme-settings";
import { UtilityAgentSetting } from "./utility-agent-setting";
import { NewChatModelSetting } from "./new-chat-model-setting";
import { utilitySelectionFromStores } from "@/lib/utility-agent";
import { NON_INTERACTIVE_CLI_PROVIDERS } from "@/lib/agent-chat/capability-defaults";
import { CommandPalette } from "@/components/overlays/command-palette";
import {
  setAiCommitMessageEnabled,
  setAiCommitMessageCli,
  setAiCommitMessageModel,
  getProjectScripts,
  getProjectScriptsForReview,
  discardProjectScriptsReview,
  setProjectScripts,
  getWorkspaceConfig,
  hasCodemuxinclude,
  getBrowserDataSize,
  clearBrowserCookies,
  clearAllBrowserData,
} from "@/tauri/commands";
import type { AppBackdropChoice, PresetStoreSnapshot, TerminalPreset, LaunchMode, AgentChatProviderKind, ModelSelection } from "@/tauri/types";
import { useDetectedEditors } from "@/stores/editor-discovery-store";
import { MultiProviderModelPicker } from "@/components/chat/pickers/MultiProviderModelPicker";
import { EditorIcon } from "@/components/icons/editor-icon";
import { PresetIcon } from "@/components/icons/preset-icon";
import {
  getPresets,
  createPreset,
  reorderPresets,
  setPresetPinned,
  setPresetBarVisible,
  deletePreset,
  updatePreset,
} from "@/tauri/commands";
import {
  detectLaunchFamily,
  familyToProviderKind,
  REASONING_FLAG_FAMILIES,
  GEMINI_MODELS,
  type LaunchModel,
  type ReasoningOption,
} from "@/lib/launch-models";
import { LaunchModelPicker } from "@/components/overlays/launch-model-picker";
import { LaunchReasoningPicker } from "@/components/overlays/launch-reasoning-picker";
import {
  refreshProviderCapabilitiesForIntent,
  selectProviderCapabilitiesLoaded,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";
import {
  useLaunchGeminiModels,
  useLaunchGeminiModelsInit,
} from "@/stores/gemini-models-store";
import { onPresetsChanged } from "@/tauri/events";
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
  sortableKeyboardCoordinates,
  useSortable,
  verticalListSortingStrategy,
} from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { Blocks, GripVertical, Star } from "lucide-react";
import { usePluginsStore } from "@/contrib/plugins-store";

import {
  buildSettingsPages,
  settingsPageFor,
  type Section,
  type SettingsSectionItem,
} from "@/lib/settings-sections";
import {
  SIDEBAR_WIDTH_DEFAULT,
  SIDEBAR_WIDTH_MAX,
  SIDEBAR_WIDTH_MIN,
  clampSidebarWidth,
} from "@/components/ui/sidebar";
import { resizeKeyAction } from "@/lib/resize-keys";
import { SettingsFooterPin } from "./settings-footer-pin";

/** Sections that render in the wide content column instead of the
 *  shared reading measure.
 *
 *  Every other section is a form or prose, where a ~768px measure is
 *  what keeps it readable on a large monitor. Usage is a dashboard: its
 *  stacked bar chart, provider lanes, quota meters and per-model rows
 *  are all laid out to consume horizontal space, and squeezing them into
 *  the reading column left two thirds of a 2560px window empty. The
 *  design canvas for the page is a 1320px content area, so the cap sits
 *  just above that — a max-width rather than a fixed width, so narrower
 *  windows simply behave as before, and capped rather than fluid so an
 *  ultrawide monitor doesn't stretch the bars into abstraction. */
const WIDE_SECTIONS: ReadonlySet<Section> = new Set<Section>(["usage"]);
/** Sections laid out as a list beside a detail panel: wider than the
 *  reading measure so both columns fit, narrower than the dashboard. */
const SPLIT_SECTIONS: ReadonlySet<Section> = new Set<Section>(["providers"]);
/** Stacked pages with rows marked as this-device-only, which explain the
 *  mark once under the page description. */
const DEVICE_SCOPED_PAGES: ReadonlySet<string> = new Set(["agents", "workspaces", "tools", "git"]);

import { KeybindEditor } from "./keybind-editor";
import { ArchiveSection } from "./archive-section";
import { InterfaceSection } from "./interface-section";
import { HostsSection } from "./hosts-section";
import { SourceControlSection } from "./source-control-section";
import {
  SectionHeader,
  SegmentedControl,
  SettingsPageTitleProvider,
  DeviceOnlyLegend,
  SettingsNotice,
  SettingsCard,
  SettingRow,
  StackedSections,
  SubsectionHeader,
} from "./settings-primitives";
import { SettingsSyncIndicator } from "./settings-sync-indicator";
import { AboutSection } from "./about-section";
import { UpdatesSection } from "./updates-section";
import { WorkflowsSection } from "./workflows-section";
import { SettingsNavSearch, revealSettingsAnchor } from "./settings-search";
import type { SettingsSearchResult } from "@/lib/settings-search";
import { RemoteAccessSection } from "./remote-access-section";
import { McpSection } from "./mcp-section";
import { OutsideAssistantsSection } from "./outside-assistants-section";
import { PermissionsSection } from "./permissions-section";
import { UsageSection } from "./usage-section";
import { SkillsSection } from "./skills-section";
import { TypographySettings } from "./typography-settings";
import { SyncSection } from "./sync-section";
import { useFeatureFlags } from "@/stores/feature-flags";
import { Eyebrow } from "@/components/ui/eyebrow";
import { useShortcutLabel } from "@/components/ui/menu-chrome";


/** Section break — adds breathing room between subsections inside a
 *  single settings page. First subsection gets no extra top margin. */
function SectionGroup({
  children,
  className,
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <section className={cn("mt-8 first:mt-0", className)}>{children}</section>
  );
}

/** Form field with label + helper + content. Used by any section
 *  that has free-form inputs (textareas, multi-input forms). Keeps
 *  label/helper rhythm identical across Projects, Git AI agent
 *  pickers, Hosts add-form, etc. */
function FormField({
  label,
  helper,
  caption,
  status,
  htmlFor,
  children,
  className,
}: {
  label: string;
  helper?: React.ReactNode;
  caption?: React.ReactNode;
  /** Right of the label: a save confirmation or similar. */
  status?: React.ReactNode;
  htmlFor?: string;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div className={cn("space-y-2", className)}>
      <div className="space-y-0.5">
        <div className="flex items-center justify-between gap-4">
          <label
            htmlFor={htmlFor}
            className="block text-body-sm leading-normal font-medium text-foreground"
          >
            {label}
          </label>
          {status}
        </div>
        {helper && (
          <p className="text-label leading-relaxed text-subtle-foreground">
            {helper}
          </p>
        )}
      </div>
      {children}
      {caption && (
        <p className="text-label leading-relaxed text-subtle-foreground">
          {caption}
        </p>
      )}
    </div>
  );
}

function SettingsNavItem({ icon: Icon, label, active, onClick }: {
  icon: React.ElementType;
  label: string;
  active: boolean;
  onClick: () => void;
}) {
  return (
    <button
      type="button"
      onClick={onClick}
      aria-current={active ? "page" : undefined}
      className={cn(
        "group/nav flex h-7.5 w-full items-center gap-2.5 rounded-control px-2 text-left text-body-sm transition-colors duration-100",
        active
          ? "bg-sel font-semibold text-foreground"
          : "text-muted-foreground hover:bg-sel hover:text-foreground",
      )}
    >
      <Icon
        aria-hidden
        className={cn(
          "size-4 shrink-0",
          active ? "text-foreground" : "text-subtle-foreground group-hover/nav:text-muted-foreground",
        )}
      />
      <span className="truncate">{label}</span>
    </button>
  );
}

/** The seam on the nav's right edge. Dragging it, or arrow keys while it is
 *  focused, resizes the nav — and with it the app sidebar, which shares the
 *  width. A double click restores the default. */
function SettingsNavResizer({
  navRef,
  width,
  onWidthChange,
}: {
  navRef: React.RefObject<HTMLElement | null>;
  width: number;
  onWidthChange: (width: number) => void;
}) {
  const [dragging, setDragging] = useState(false);
  const onPointerDown = (e: React.PointerEvent) => {
    const nav = navRef.current;
    if (!nav) return;
    e.preventDefault();
    setDragging(true);
    const left = nav.getBoundingClientRect().left;
    let next = width;
    let frame = 0;
    // Track the cursor on the element itself and commit once on release, so
    // a drag re-renders Settings once rather than on every move.
    const onMove = (ev: PointerEvent) => {
      next = clampSidebarWidth(Math.round(ev.clientX - left));
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        nav.style.width = `${next}px`;
      });
    };
    const onUp = () => {
      cancelAnimationFrame(frame);
      window.removeEventListener("pointermove", onMove);
      window.removeEventListener("pointerup", onUp);
      setDragging(false);
      onWidthChange(next);
    };
    window.addEventListener("pointermove", onMove);
    window.addEventListener("pointerup", onUp);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    const action = resizeKeyAction(e, "vertical");
    if (!action) return;
    e.preventDefault();
    onWidthChange(
      clampSidebarWidth(
        action.kind === "min" ? SIDEBAR_WIDTH_MIN : action.kind === "max" ? SIDEBAR_WIDTH_MAX : width + action.px,
      ),
    );
  };
  return (
    <div
      role="separator"
      aria-orientation="vertical"
      aria-label="Resize settings navigation"
      aria-valuenow={width}
      aria-valuemin={SIDEBAR_WIDTH_MIN}
      aria-valuemax={SIDEBAR_WIDTH_MAX}
      tabIndex={0}
      data-dragging={dragging || undefined}
      onPointerDown={onPointerDown}
      onKeyDown={onKeyDown}
      onDoubleClick={() => onWidthChange(SIDEBAR_WIDTH_DEFAULT)}
      className="absolute inset-y-0 -right-0.5 z-20 w-1 cursor-col-resize bg-transparent transition-colors duration-100 outline-none hover:bg-foreground/20 focus-visible:bg-ring/60 data-[dragging]:bg-foreground/30"
    />
  );
}

/** The sections of a stacked page, listed under its nav row. The section
 *  being read is marked; choosing one scrolls to it. */
function OnThisPage({
  sections,
  current,
  onSelect,
}: {
  sections: SettingsSectionItem[];
  current: Section | null;
  onSelect: (section: Section, index: number) => void;
}) {
  return (
    <nav aria-label="On this page" className="flex flex-col pt-px pb-1.5">
      {sections.map((item, index) => (
        <button
          key={item.id}
          type="button"
          aria-current={current === item.id ? "location" : undefined}
          onClick={() => onSelect(item.id, index)}
          className={cn(
            "flex h-7 w-full items-center truncate rounded-control pr-2 pl-8.5 text-left text-label transition-colors duration-100 hover:bg-sel",
            current === item.id
              ? "font-semibold text-foreground"
              : "text-subtle-foreground hover:text-foreground",
          )}
        >
          <span className="truncate">{item.label}</span>
        </button>
      ))}
    </nav>
  );
}

/** Synced text setting that writes once per edit (blur or Enter) rather than
 *  per keystroke, so other devices never see a half-typed branch name. An
 *  empty value is refused and the saved one comes back. */
function BaseBranchInput({ value, onCommit }: { value: string; onCommit: (v: string) => void }) {
  const [draft, setDraft] = useState(value);
  useEffect(() => setDraft(value), [value]);
  const empty = !draft.trim();
  const commit = () => {
    const next = draft.trim();
    if (!next) {
      setDraft(value);
      return;
    }
    if (next !== draft) setDraft(next);
    if (next !== value) onCommit(next);
  };
  return (
    <Input
      aria-label="Default base branch"
      // Flags a blank draft while typing; leaving the field restores the saved branch.
      aria-invalid={empty || undefined}
      title={empty ? "A base branch is required" : undefined}
      value={draft}
      onChange={(e) => setDraft(e.target.value)}
      onBlur={commit}
      onKeyDown={(e) => {
        if (e.key === "Enter") e.currentTarget.blur();
        else if (e.key === "Escape" && draft !== value) {
          // Escape discards the unsaved edit.
          e.preventDefault();
          setDraft(value);
        }
      }}
      placeholder="main"
      className="w-36 font-mono"
    />
  );
}

/** Slider whose value reads live beside it while dragging but persists only
 *  when the drag ends — one synced write instead of one per tick. */
function CommitSlider({
  value,
  format,
  onCommit,
  min,
  max,
  step,
}: {
  value: number;
  format: (v: number) => string;
  onCommit: (v: number) => void;
  min: number;
  max: number;
  step: number;
}) {
  const [live, setLive] = useState(value);
  useEffect(() => setLive(value), [value]);
  return (
    <div className="flex items-center gap-3">
      <span className="min-w-26 text-right text-label tabular-nums text-muted-foreground">
        {format(live)}
      </span>
      <Slider
        value={[live]}
        onValueChange={([v]) => setLive(v)}
        onValueCommit={([v]) => {
          if (v !== value) onCommit(v);
        }}
        min={min}
        max={max}
        step={step}
        className="w-36"
      />
    </div>
  );
}

/** Options for the default agent-browser viewport. "default" maps to
 *  null (built-in 1280×800 baseline); other values are `WxH` spec
 *  strings stored verbatim in `browser.default_viewport` and consumed
 *  by the Rust side (fresh-daemon apply + `viewport reset` target). */
const DEFAULT_VIEWPORT_OPTIONS = [
  { value: "default", label: "Default (1280×800)" },
  { value: "1920x1080", label: "Full HD (1920×1080)" },
  { value: "2560x1440", label: "QHD (2560×1440)" },
  { value: "3840x2160", label: "4K (3840×2160)" },
] as const;

function BrowserSection() {
  const [dataSize, setDataSize] = useState<number | null>(null);
  const [clearing, setClearing] = useState<string | null>(null);
  const [message, setMessage] = useState<{ text: string; failed: boolean } | null>(null);
  const { confirm, dialog: confirmDialog } = useConfirm();
  const defaultViewport = useSyncedSettingsStore(selectBrowserDefaultViewport);
  const updateSyncedSetting = useSyncedSettingsStore((s) => s.updateSetting);

  const refreshSize = () => {
    getBrowserDataSize().then(setDataSize).catch(() => setDataSize(0));
  };

  useEffect(() => { refreshSize(); }, []);

  const handleClearCookies = async () => {
    const confirmed = await confirm({
      title: "Clear cookies and site data?",
      description:
        "Saved cookies and session storage are removed from the built-in browser. You'll need to sign in to sites and accept cookie consent pages again.",
      confirmLabel: "Clear cookies",
      destructive: true,
    });
    if (!confirmed) return;
    setClearing("cookies");
    setMessage(null);
    try {
      await clearBrowserCookies();
      setMessage({ text: "Cookies and site data cleared.", failed: false });
      refreshSize();
    } catch (e) {
      setMessage({ text: `Couldn't clear cookies: ${e}`, failed: true });
    } finally {
      setClearing(null);
    }
  };

  const handleClearAll = async () => {
    const confirmed = await confirm({
      title: "Clear all browser data?",
      description:
        "This resets the built-in browser profile. Cookies, cache, screenshots and all saved data are deleted.",
      confirmLabel: "Clear all data",
      destructive: true,
    });
    if (!confirmed) return;
    setClearing("all");
    setMessage(null);
    try {
      await clearAllBrowserData();
      setMessage({ text: "All browser data cleared.", failed: false });
      refreshSize();
    } catch (e) {
      setMessage({ text: `Couldn't clear browser data: ${e}`, failed: true });
    } finally {
      setClearing(null);
    }
  };

  return (
    <div>
      <SectionHeader
        title="Browser"
        description="Manage the built-in browser profile used by agents and browser panes."
      />
      <div className="space-y-1">
        <SettingRow
          label="Default viewport"
          description="Starting page size for agent browser sessions and the 'viewport reset' target. Match your monitor so agent screenshots look like your own browser."
        >
          <Select
            value={defaultViewport ?? "default"}
            onValueChange={(v) => {
              updateSyncedSetting(
                "browser",
                "default_viewport",
                v === "default" ? null : v,
              ).catch(console.error);
            }}
          >
            <SelectTrigger className="w-48">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {DEFAULT_VIEWPORT_OPTIONS.map((o) => (
                <SelectItem key={o.value} value={o.value}>
                  {o.label}
                </SelectItem>
              ))}
              {/* A custom value set elsewhere (CLI, another device) that
                  isn't one of the canned options still renders instead of
                  showing an empty trigger. */}
              {defaultViewport !== null &&
                !DEFAULT_VIEWPORT_OPTIONS.some((o) => o.value === defaultViewport) && (
                  <SelectItem value={defaultViewport}>{defaultViewport}</SelectItem>
                )}
            </SelectContent>
          </Select>
        </SettingRow>
        <SettingRow
          label="Profile storage"
          description="Total size of cached browser data, screenshots, and session files."
        >
          <span className="text-body-sm text-muted-foreground tabular-nums">
            {dataSize === null ? "…" : formatBytes(dataSize)}
          </span>
        </SettingRow>
        {!isRemoteClient() && (
          <SettingRow
            label="Clear cookies & site data"
            description="Removes saved cookies and session storage. You'll need to re-accept cookie consent pages."
          >
            <Button
              variant="outline"
              size="sm"
              disabled={clearing !== null}
              onClick={handleClearCookies}
            >
              {clearing === "cookies" ? "Clearing…" : "Clear cookies"}
            </Button>
          </SettingRow>
        )}
        {!isRemoteClient() && (
          <SettingRow
            label="Clear all browser data"
            description="Completely resets the browser profile. Removes cookies, cache, screenshots, and all saved data."
          >
            <Button
              variant="outline"
              size="sm"
              className="text-bad hover:bg-bad-soft"
              disabled={clearing !== null}
              onClick={handleClearAll}
            >
              {clearing === "all" ? "Clearing…" : "Clear all data"}
            </Button>
          </SettingRow>
        )}
      </div>
      {message && (
        <SettingsNotice
          status={message.failed ? "failed" : "done"}
          role={message.failed ? "alert" : "status"}
          className="mt-3"
        >
          {message.text}
        </SettingsNotice>
      )}
      {confirmDialog}
    </div>
  );
}

// Trigger styling that makes the launch model/reasoning pickers render as
// full-width form fields matching the editor's Select dropdowns, instead of
// the composer's rounded-full pills. tailwind-merge lets these override the
// pickers' built-in pill classes (rounded-full, text-label, etc.).
const LAUNCH_FIELD_TRIGGER =
  "h-8 w-full justify-between rounded-md border border-line-strong bg-popover px-2.5 text-body-sm font-normal text-foreground hover:bg-sel";

/** Wrap a string as a double-quoted shell argument. */
function quotePrompt(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/** Assemble a structured preset's launchable command: base agent command +
 *  the prompt as a trailing positional. Model/reasoning are NOT baked in —
 *  they ride in `model_selection` and are applied at launch. */
function structuredCommandFor(agentCommand: string, prompt: string): string {
  const p = prompt.trim();
  return p ? `${agentCommand} ${quotePrompt(p)}` : agentCommand;
}

/** Report a failed write the user would otherwise never hear about. */
function reportFailure(message: string) {
  return (error: unknown) => {
    console.error(`[settings] ${message}:`, error);
    toast.error(message, { description: String(error) });
  };
}

/** Deleting a custom preset cannot be undone, from the list or the editor. */
function confirmPresetDelete(
  confirm: ReturnType<typeof useConfirm>["confirm"],
  name: string,
): Promise<boolean> {
  return confirm({
    title: `Delete "${name}"?`,
    description: "The preset is removed from Settings and the preset bar. This can't be undone.",
    confirmLabel: "Delete preset",
    destructive: true,
  });
}

type ProjectField = "includes" | "setup" | "teardown" | "run";

/** Shape the Projects form into what `setProjectScripts` stores: one entry
 *  per non-blank line. */
function projectScriptsFrom(
  setup: string,
  teardown: string,
  run: string,
  includes: string,
) {
  const lines = (text: string) =>
    text.trim() ? text.trim().split("\n").filter((l) => l.trim()) : [];
  return {
    setup: lines(setup),
    teardown: lines(teardown),
    run: run.trim() || null,
    worktree_includes: lines(includes),
  };
}

/** A brief "Saved" beside a Projects field after its blur-save lands. */
function SavedNote({ visible }: { visible: boolean }) {
  return (
    <span
      aria-hidden={!visible || undefined}
      className={cn(
        "flex items-center gap-1 text-label text-muted-foreground transition-opacity duration-150 motion-reduce:transition-none",
        visible ? "opacity-100" : "opacity-0",
      )}
    >
      <Check className="size-3" aria-hidden />
      Saved
    </span>
  );
}

function PresetSheetContent({ children, onDismiss }: {
  children: React.ReactNode;
  onDismiss: () => void;
}) {
  const content = useRef<HTMLDivElement>(null);
  if (useMobileLayout()) {
    return (
      <MobileSheetContent
        ref={content}
        className="mobile-preset-editor"
        onDismiss={onDismiss}
        showCloseButton={false}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          content.current?.focus({ preventScroll: true });
        }}
      >
        {children}
      </MobileSheetContent>
    );
  }
  return (
    <SheetContent side="right" className="sm:max-w-xl w-full flex flex-col gap-0 p-0" showCloseButton={false}>
      {children}
    </SheetContent>
  );
}

function PresetEditorSheet({
  preset,
  open,
  onOpenChange,
  agentOptions,
  isDraft = false,
  onCreate,
}: {
  preset: TerminalPreset | null;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Builtin CLI agents shown in the Agent dropdown (id, command, icon). */
  agentOptions: TerminalPreset[];
  /** When true, this is an unsaved new preset — nothing is persisted until
   *  the user presses "Create preset". Edits stay local; auto-save is off. */
  isDraft?: boolean;
  onCreate: (payload: Parameters<typeof createPreset>[0]) => Promise<void>;
}) {
  const mobile = useMobileLayout();
  const [creating, setCreating] = useState(false);
  // Capability stores — shared with the New Workspace launch picker, so a
  // preset picks models from the exact same live-harvested source.
  const claudeCaps = useProviderCapabilities((s) => s.claude);
  const codexCaps = useProviderCapabilities((s) => s.codex);
  const opencodeCaps = useProviderCapabilities((s) => s.opencode);
  const geminiModels = useLaunchGeminiModels((s) => s.models);
  useLaunchGeminiModelsInit();

  const [name, setName] = useState("");
  const [description, setDescription] = useState("");
  const [commands, setCommands] = useState<string[]>([""]);
  const [launchMode, setLaunchMode] = useState<LaunchMode>("new_tab");
  const [pinned, setPinned] = useState(true);
  const [autoRunOnWorkspace, setAutoRunOnWorkspace] = useState(false);
  const [autoRunOnNewTab, setAutoRunOnNewTab] = useState(false);
  // Structured ("agent launcher") state.
  const [structured, setStructured] = useState(false);
  const [agentCommand, setAgentCommand] = useState("");
  const [modelSelection, setModelSelection] = useState<ModelSelection>({
    model: null,
    reasoning: null,
    context: null,
  });
  const [prompt, setPrompt] = useState("");
  const { confirm, dialog: confirmDialog } = useConfirm();

  // Sync when preset changes
  useEffect(() => {
    if (!preset) return;
    setName(preset.name);
    setDescription(preset.description ?? "");
    setCommands(preset.commands.length > 0 ? [...preset.commands] : [""]);
    setLaunchMode(preset.launch_mode);
    setPinned(preset.pinned);
    setAutoRunOnWorkspace(preset.auto_run_on_workspace);
    setAutoRunOnNewTab(preset.auto_run_on_new_tab);
    const lc = preset.launch_config ?? null;
    setStructured(lc != null);
    setAgentCommand(lc?.agent_command ?? "");
    setModelSelection(
      lc?.model_selection ?? { model: null, reasoning: null, context: null },
    );
    setPrompt(lc?.prompt ?? "");
  }, [preset]);

  // ── Launch model/reasoning sourcing (mirrors new-workspace-dialog) ──
  const launchFamily = detectLaunchFamily(agentCommand);
  const launchProviderKind = launchFamily ? familyToProviderKind(launchFamily) : null;
  const launchCapabilitiesLoaded = useProviderCapabilities((state) =>
    launchProviderKind
      ? selectProviderCapabilitiesLoaded(state, launchProviderKind)
      : true,
  );
  const launchCaps =
    launchFamily === "claude"
      ? claudeCaps
      : launchFamily === "codex"
        ? codexCaps
        : launchFamily === "opencode"
          ? opencodeCaps
          : null;
  const launchModels = useMemo<LaunchModel[]>(() => {
    if (launchFamily === "gemini") return geminiModels ?? GEMINI_MODELS;
    return (
      launchCaps?.models.map((m) => ({
        id: m.id,
        label: m.label,
        subProvider: m.sub_provider,
      })) ?? []
    );
  }, [launchFamily, launchCaps, geminiModels]);
  const launchModelsLoading =
    launchFamily !== null &&
    launchFamily !== "gemini" &&
    launchProviderKind !== null &&
    !launchCapabilitiesLoaded &&
    launchModels.length === 0;
  const launchCapsModel = useMemo(
    () => launchCaps?.models.find((m) => m.id === modelSelection.model) ?? null,
    [launchCaps, modelSelection.model],
  );
  const reasoningOptions = useMemo<ReasoningOption[]>(() => {
    if (!launchFamily || !REASONING_FLAG_FAMILIES.has(launchFamily)) return [];
    const labels = launchCaps?.effort_label_map ?? {};
    return (launchCapsModel?.effort_levels ?? []).map((lvl) => ({
      value: lvl,
      label: labels[lvl] ?? lvl,
    }));
  }, [launchFamily, launchCaps, launchCapsModel]);
  const launchContextOptions = useMemo<ReasoningOption[]>(
    () =>
      (launchCapsModel?.context_window_options ?? []).map((o) => ({
        value: o.value,
        label: o.label,
      })),
    [launchCapsModel],
  );
  const capsReady = launchFamily === "gemini" || launchCaps !== null;
  const effectiveReasoning =
    !capsReady || reasoningOptions.some((o) => o.value === modelSelection.reasoning)
      ? modelSelection.reasoning
      : null;
  const effectiveContext =
    !capsReady ||
    launchContextOptions.some((o) => o.value === modelSelection.context)
      ? modelSelection.context
      : null;

  // Preset editing is explicit provider intent. Keep a persisted catalog on
  // screen while its first live refresh for this renderer runs in the
  // background, including when the cached slot is already non-null.
  useEffect(() => {
    if (!open || !launchProviderKind) return;
    void refreshProviderCapabilitiesForIntent(launchProviderKind);
  }, [open, launchProviderKind]);

  if (!preset) return null;

  // The agent dropdown selection + icon, derived from the base command.
  const selectedAgentId =
    agentOptions.find((a) => a.commands[0] === agentCommand)?.id ?? "";
  const agentIcon =
    agentOptions.find((a) => a.id === selectedAgentId)?.icon ?? preset.icon;

  // Unified save (no-op for drafts). Immediate handlers (pickers/selects
  // fire before React state settles) pass explicit overrides. Structured
  // presets store the assembled command + launch_config; raw presets store
  // the literal commands. Fields not passed are left untouched on the Rust
  // side, so e.g. the auto-run toggles never wipe launch_config.
  const save = (over?: Partial<{
    launchMode: LaunchMode;
    agentCommand: string;
    modelSelection: ModelSelection;
    prompt: string;
    icon: string | null;
    commands: string[];
    autoRunOnWorkspace: boolean;
    autoRunOnNewTab: boolean;
  }>) => {
    if (isDraft) return;
    const lm = over?.launchMode ?? launchMode;
    const aw = over?.autoRunOnWorkspace ?? autoRunOnWorkspace;
    const an = over?.autoRunOnNewTab ?? autoRunOnNewTab;
    if (structured) {
      const ac = over?.agentCommand ?? agentCommand;
      const ms = over?.modelSelection ?? modelSelection;
      const pr = over?.prompt ?? prompt;
      const cmd = structuredCommandFor(ac, pr);
      const ic =
        over?.icon ??
        (agentOptions.find((a) => a.commands[0] === ac)?.icon ?? preset.icon);
      updatePreset({
        id: preset.id,
        name,
        description: description || null,
        commands: cmd ? [cmd] : [],
        workingDirectory: preset.working_directory,
        launchMode: lm,
        icon: ic,
        autoRunOnWorkspace: aw,
        autoRunOnNewTab: an,
        launchConfig: { agent_command: ac, model_selection: ms, prompt: pr },
      }).catch(reportFailure("Couldn't save the preset"));
    } else {
      updatePreset({
        id: preset.id,
        name,
        description: description || null,
        commands: over?.commands ?? commands.filter((c) => c.trim()),
        workingDirectory: preset.working_directory,
        launchMode: lm,
        icon: preset.icon,
        autoRunOnWorkspace: aw,
        autoRunOnNewTab: an,
      }).catch(reportFailure("Couldn't save the preset"));
    }
  };

  const handleAgentChange = (agentId: string) => {
    const opt = agentOptions.find((a) => a.id === agentId);
    if (!opt) return;
    const ac = opt.commands[0] ?? "";
    // Model/reasoning are agent-specific — reset them when the agent
    // changes; the user's prompt is preserved.
    const ms: ModelSelection = { model: null, reasoning: null, context: null };
    setAgentCommand(ac);
    setModelSelection(ms);
    save({ agentCommand: ac, modelSelection: ms, icon: opt.icon ?? null });
  };

  const handleModelChange = (model: string | null) => {
    // Picking "Default" (null) clears reasoning/context too — they are
    // attributes of a concrete model.
    const ms: ModelSelection =
      model === null
        ? { model: null, reasoning: null, context: null }
        : { ...modelSelection, model };
    setModelSelection(ms);
    save({ modelSelection: ms });
  };

  const handleReasoningChange = (reasoning: string) => {
    const ms = { ...modelSelection, reasoning };
    setModelSelection(ms);
    save({ modelSelection: ms });
  };

  const handleContextChange = (context: string) => {
    const ms = { ...modelSelection, context };
    setModelSelection(ms);
    save({ modelSelection: ms });
  };

  // Switch between the structured "agent launcher" and raw command editors.
  const handleModeChange = (mode: string) => {
    if (mode === "structured" && !structured) {
      const opt =
        agentOptions.find((a) => a.id === "builtin-claude") ?? agentOptions[0];
      const ac = opt?.commands[0] ?? "";
      const ms: ModelSelection = { model: null, reasoning: null, context: null };
      setStructured(true);
      setAgentCommand(ac);
      setModelSelection(ms);
      if (!isDraft) {
        const cmd = structuredCommandFor(ac, prompt);
        updatePreset({
          id: preset.id,
          name,
          description: description || null,
          commands: cmd ? [cmd] : [],
          workingDirectory: preset.working_directory,
          launchMode,
          icon: opt?.icon ?? preset.icon,
          launchConfig: { agent_command: ac, model_selection: ms, prompt },
        }).catch(reportFailure("Couldn't save the preset"));
      }
    } else if (mode === "raw" && structured) {
      const cmd = structuredCommandFor(agentCommand, prompt);
      const cmds = cmd ? [cmd] : [];
      setStructured(false);
      setCommands(cmds.length > 0 ? cmds : [""]);
      if (!isDraft) {
        updatePreset({
          id: preset.id,
          name,
          description: description || null,
          commands: cmds,
          workingDirectory: preset.working_directory,
          launchMode,
          icon: preset.icon,
          clearLaunchConfig: true,
        }).catch(reportFailure("Couldn't save the preset"));
      }
    }
  };

  const handleDelete = async () => {
    if (!(await confirmPresetDelete(confirm, preset.name))) return;
    deletePreset(preset.id).catch(reportFailure("Couldn't delete the preset"));
    onOpenChange(false);
  };

  // Text fields save on blur, but Escape or Done can close the sheet while one
  // still has focus, and the unmount never blurs it. Flush those edits first.
  const textEdited =
    name !== preset.name ||
    description !== (preset.description ?? "") ||
    (structured
      ? prompt !== (preset.launch_config?.prompt ?? "")
      : commands.filter((c) => c.trim()).join("\n") !== preset.commands.join("\n"));
  const draftEdited = isDraft && (
    textEdited || pinned !== preset.pinned || launchMode !== preset.launch_mode ||
    structured !== !!preset.launch_config || (structured && (
      agentCommand !== preset.launch_config?.agent_command ||
      modelSelection.model !== preset.launch_config?.model_selection.model ||
      modelSelection.reasoning !== preset.launch_config?.model_selection.reasoning ||
      modelSelection.context !== preset.launch_config?.model_selection.context
    ))
  );
  const handleOpenChange = async (next: boolean) => {
    if (creating) return;
    if (!next && mobile && draftEdited && !(await confirm({
      title: "Discard this preset?",
      description: "Your changes to this new preset will be lost.",
      confirmLabel: "Discard preset",
      cancelLabel: "Keep editing",
      destructive: true,
    }))) return;
    if (!next && textEdited) save();
    onOpenChange(next);
  };

  const handlePinnedChange = (checked: boolean) => {
    setPinned(checked);
    if (isDraft) return;
    setPresetPinned(preset.id, checked).catch(reportFailure("Couldn't pin the preset"));
  };

  // Snapshot of local editor state shaped for `createPreset` — used when a
  // draft is confirmed.
  const buildCreatePayload = (): Parameters<typeof createPreset>[0] => {
    if (structured) {
      const cmd = structuredCommandFor(agentCommand, prompt);
      return {
        name: name.trim() || "New preset",
        description: description.trim() || null,
        commands: cmd ? [cmd] : [],
        workingDirectory: preset.working_directory ?? null,
        launchMode,
        pinned,
        icon: agentIcon,
        launchConfig: {
          agent_command: agentCommand,
          model_selection: modelSelection,
          prompt,
        },
      };
    }
    return {
      name: name.trim() || "New preset",
      description: description.trim() || null,
      commands: commands.filter((c) => c.trim()),
      workingDirectory: preset.working_directory ?? null,
      launchMode,
      pinned,
      icon: preset.icon,
      launchConfig: null,
    };
  };

  const handleCreate = async () => {
    if (creating) return;
    setCreating(true);
    try {
      await onCreate(buildCreatePayload());
    } catch (error) {
      toast.failure("Couldn't create the preset", error);
    } finally {
      setCreating(false);
    }
  };

  const handleCommandChange = (index: number, value: string) => {
    const next = [...commands];
    next[index] = value;
    setCommands(next);
  };

  const handleCommandBlur = () => save();

  const addCommand = () => setCommands([...commands, ""]);

  const removeCommand = (index: number) => {
    const next = commands.filter((_, i) => i !== index);
    const cleaned = next.length > 0 ? next : [""];
    setCommands(cleaned);
    save({ commands: cleaned.filter((c) => c.trim()) });
  };

  return (
    <Sheet open={open} onOpenChange={handleOpenChange}>
      <PresetSheetContent onDismiss={() => void handleOpenChange(false)}>
        {/* Header */}
        <SheetHeader className="px-5 pt-5 pb-3">
          <SheetTitle className="flex items-center gap-2 text-body">
            <PresetIcon icon={agentIcon} className="size-4 shrink-0" />
            <span className="truncate">{name || preset.name}</span>
          </SheetTitle>
          <SheetDescription>
            Configure how this preset launches.
          </SheetDescription>
        </SheetHeader>

        {/* Scrollable content */}
        <div
          data-mobile-unsaved={mobile && draftEdited ? "" : undefined}
          className="flex-1 space-y-5 overflow-y-auto px-5 py-3"
          onKeyDown={(event) => {
            if (mobile && event.key === "Enter" && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement) {
              event.preventDefault();
              event.target.blur();
            }
          }}
        >
          {/* Name */}
          <div className="space-y-2">
            <label className="text-body-sm font-medium text-foreground">Name</label>
            <Input
              aria-label="Name"
              value={name}
              onChange={(e) => setName(e.target.value)}
              onBlur={() => name !== preset.name && save()}
              placeholder="e.g. Git Pull"
            />
          </div>

          {/* Description */}
          <div className="space-y-2">
            <label className="text-body-sm font-medium text-foreground">Description</label>
            <Input
              aria-label="Description"
              value={description}
              onChange={(e) => setDescription(e.target.value)}
              onBlur={() => save()}
              placeholder="Optional description"
            />
          </div>

          {/* Type — agent launcher vs raw command */}
          <div className="space-y-2">
            <label className="text-body-sm font-medium text-foreground">Type</label>
            <Select value={structured ? "structured" : "raw"} onValueChange={handleModeChange}>
              <SelectTrigger>
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="structured">Agent launcher</SelectItem>
                <SelectItem value="raw">Raw command</SelectItem>
              </SelectContent>
            </Select>
            <p className="text-label text-muted-foreground">
              {structured
                ? "Pick an agent, model, and prompt — Codemux builds the command."
                : "Type the exact shell command(s) to run."}
            </p>
          </div>

          {structured ? (
            <div className="space-y-5">
              {/* Agent */}
              <div className="space-y-2">
                <label className="text-body-sm font-medium text-foreground">Agent</label>
                <Select value={selectedAgentId} onValueChange={handleAgentChange}>
                  <SelectTrigger>
                    <SelectValue placeholder="Select an agent" />
                  </SelectTrigger>
                  <SelectContent>
                    {agentOptions.map((a) => (
                      <SelectItem key={a.id} value={a.id}>
                        <span className="flex items-center gap-2">
                          <PresetIcon icon={a.icon} className="size-3.5" />
                          {a.name}
                        </span>
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>

              {/* Model + reasoning — the same capability-driven pickers the
                  New Workspace dialog uses, but styled as full-width form
                  fields (via triggerClassName) to match the Select fields in
                  this editor instead of the composer's rounded-full pills.
                  Shown only for agents Codemux can inject a model flag for
                  (Claude/Codex/OpenCode/Gemini); applied at launch via
                  apply_model_selection. */}
              {launchFamily ? (
                <>
                  <div className="space-y-2">
                    <label className="text-body-sm font-medium text-foreground">Model</label>
                    <LaunchModelPicker
                      providerKind={launchProviderKind}
                      models={launchModels}
                      loading={launchModelsLoading}
                      selectedModel={modelSelection.model}
                      onModelChange={handleModelChange}
                      triggerClassName={LAUNCH_FIELD_TRIGGER}
                    />
                  </div>
                  {(reasoningOptions.length > 0 ||
                    launchContextOptions.length > 0) && (
                    <div className="space-y-2">
                      <label className="text-body-sm font-medium text-foreground">Reasoning</label>
                      <LaunchReasoningPicker
                        reasoningOptions={reasoningOptions}
                        selectedReasoning={effectiveReasoning}
                        defaultReasoning={launchCapsModel?.default_effort ?? null}
                        onReasoningChange={handleReasoningChange}
                        contextOptions={launchContextOptions}
                        selectedContext={effectiveContext}
                        defaultContext={
                          launchCapsModel?.context_window_options.find(
                            (o) => o.is_default,
                          )?.value ?? null
                        }
                        onContextChange={handleContextChange}
                        triggerClassName={LAUNCH_FIELD_TRIGGER}
                      />
                    </div>
                  )}
                  <p className="text-label text-muted-foreground">
                    Applied at launch. Leave on Default to use the agent's default.
                  </p>
                </>
              ) : (
                <div className="space-y-2">
                  <label className="text-body-sm font-medium text-foreground">Model</label>
                  <p className="text-label text-muted-foreground">
                    Model selection isn't available for this agent.
                  </p>
                </div>
              )}

              {/* Prompt */}
              <div className="space-y-2">
                <label className="text-body-sm font-medium text-foreground">Prompt</label>
                <Textarea
                  aria-label="Prompt"
                  value={prompt}
                  onChange={(e) => setPrompt(e.target.value)}
                  onBlur={() => save()}
                  placeholder="e.g. pull the latest changes and resolve any conflicts"
                  className="min-h-18 text-body-sm"
                />
                <p className="text-label text-muted-foreground">
                  Sent to the agent as its first instruction. Leave blank to just launch the agent.
                </p>
              </div>
            </div>
          ) : (
            /* Raw commands */
            <div className="space-y-2">
              <label className="text-body-sm font-medium text-foreground">Commands</label>
              <div className="flex flex-col gap-1.5">
                {commands.map((cmd, i) => (
                  <div key={i} className="group/cmd flex items-center gap-2">
                    <Input
                      aria-label={`Command ${i + 1}`}
                      autoCapitalize="none"
                      autoCorrect="off"
                      spellCheck={false}
                      value={cmd}
                      onChange={(e) => handleCommandChange(i, e.target.value)}
                      onBlur={handleCommandBlur}
                      placeholder="e.g. bun run dev"
                      className="min-w-0 flex-1 font-mono text-body-sm"
                    />
                    {commands.length > 1 && (
                      <Button
                        variant="ghost"
                        size="icon-xs"
                        onClick={() => removeCommand(i)}
                        className="shrink-0 opacity-0 transition-opacity duration-150 group-focus-within/cmd:opacity-100 group-hover/cmd:opacity-100 hover:bg-bad-soft hover:text-bad"
                        aria-label="Remove command"
                      >
                        <X className="size-3.5" />
                      </Button>
                    )}
                  </div>
                ))}
                <Button
                  variant="ghost"
                  size="sm"
                  className="mt-1 w-fit text-muted-foreground"
                  onClick={addCommand}
                >
                  <Plus className="size-3.5" />
                  Add command
                </Button>
              </div>
            </div>
          )}

          {/* Advanced section */}
          <div className="space-y-5 pt-3">
            <Eyebrow>Advanced</Eyebrow>

            {/* Launch Mode */}
            <div className="space-y-2">
              <label className="text-body-sm font-medium text-foreground">Launch mode</label>
              <Select
                value={launchMode}
                onValueChange={(v: LaunchMode) => {
                  setLaunchMode(v);
                  save({ launchMode: v });
                }}
              >
                <SelectTrigger>
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="new_tab">Open in new tab</SelectItem>
                  <SelectItem value="split_pane">Split pane</SelectItem>
                </SelectContent>
              </Select>
            </div>

            {/* Auto-run — hidden for unsaved drafts (applies to an existing
                preset; configurable after the preset is created). */}
            {!isDraft && (
            <div className="space-y-3">
              <label className="text-body-sm font-medium text-foreground">Auto-run</label>
              <div className="space-y-4">
                <div className="flex items-start gap-3">
                  <Switch
                    aria-label="When creating a workspace"
                    checked={autoRunOnWorkspace}
                    onCheckedChange={(checked) => {
                      setAutoRunOnWorkspace(checked);
                      save({ autoRunOnWorkspace: checked });
                    }}
                    className="mt-0.5"
                  />
                  <div className="space-y-0.5">
                    <p className="text-body-sm font-medium text-foreground">When creating a workspace</p>
                    <p className="text-label text-muted-foreground">
                      Automatically launch this preset for new workspaces.
                    </p>
                  </div>
                </div>
                <div className="flex items-start gap-3">
                  <Switch
                    aria-label="When opening a new tab"
                    checked={autoRunOnNewTab}
                    onCheckedChange={(checked) => {
                      setAutoRunOnNewTab(checked);
                      save({ autoRunOnNewTab: checked });
                    }}
                    className="mt-0.5"
                  />
                  <div className="space-y-0.5">
                    <p className="text-body-sm font-medium text-foreground">When opening a new tab</p>
                    <p className="text-label text-muted-foreground">
                      Automatically launch this preset for new tabs.
                    </p>
                  </div>
                </div>
              </div>
            </div>
            )}

            {/* Pinned */}
            <div className="flex items-center justify-between">
              <div className="space-y-0.5">
                <p className="text-body-sm font-medium text-foreground">Show in preset bar</p>
                <p className="text-label text-muted-foreground">
                  Pin this preset to the quick-launch bar
                </p>
              </div>
              <Switch aria-label="Show in preset bar" checked={pinned} onCheckedChange={handlePinnedChange} />
            </div>
          </div>
        </div>

        {/* Footer */}
        <SheetFooter className="px-5 pt-3 pb-5 sm:flex-row sm:items-center sm:justify-between">
          {isDraft ? (
            <Button variant="ghost" size="sm" disabled={creating} onClick={() => void handleOpenChange(false)}>
              Cancel
            </Button>
          ) : !preset.is_builtin ? (
            <Button
              variant="destructive"
              size="sm"
              onClick={() => void handleDelete()}
            >
              Delete preset
            </Button>
          ) : (
            <div />
          )}
          <Button
            size="sm"
            disabled={creating}
            onClick={isDraft ? handleCreate : () => handleOpenChange(false)}
          >
            {creating ? "Creating…" : isDraft ? "Create preset" : "Done"}
          </Button>
        </SheetFooter>
      </PresetSheetContent>
      {confirmDialog}
    </Sheet>
  );
}

/** Commit-message agent row. With no override stored, commit messages run on
 *  whatever the Utility agent resolves to *at generation time*, so the picker
 *  only displays that resolution — writing it into the override keys would
 *  freeze today's automatic pick forever. Picking a model here is the
 *  deliberate override; "Use default" clears it again. */
function AiCommitMessageAgentRow({ disabled }: { disabled: boolean }) {
  const config = useAppStore((s) => s.appState?.config);
  const storeSet = useSettingsStore((s) => s.set);
  // Subscribed purely so the displayed fallback re-resolves when the Utility
  // agent setting or a provider's model catalog changes.
  const settings = useSettingsStore((s) => s.settings);
  const capabilities = useProviderCapabilities();
  const utility = useMemo(
    () => utilitySelectionFromStores(),
    [settings, capabilities],
  );
  const hasOverride = Boolean(
    config?.ai_commit_message_cli || config?.ai_commit_message_model,
  );
  const provider = (config?.ai_commit_message_cli ??
    utility?.provider ??
    "claude") as AgentChatProviderKind;
  const model =
    config?.ai_commit_message_model ??
    (utility?.provider === provider ? utility.model : null);

  return (
    <div className="flex items-center gap-2">
      <MultiProviderModelPicker
        // `generate_commit_message` dispatches through
        // `build_resolver_argv`, whose only arms are claude / codex /
        // opencode — an unrecognized CLI silently falls through to the
        // claude arm and would run the claude binary with another
        // provider's model slug.
        allowedProviders={NON_INTERACTIVE_CLI_PROVIDERS}
        provider={provider}
        model={model}
        onProviderModelChange={(nextProvider, nextModel) => {
          const failed = reportFailure("Couldn't save the commit message agent");
          setAiCommitMessageCli(nextProvider).catch(failed);
          storeSet("ai_commit_message_cli", nextProvider);
          setAiCommitMessageModel(nextModel ?? "").catch(failed);
          storeSet("ai_commit_message_model", nextModel ?? "");
        }}
        disabled={disabled}
      />
      {hasOverride ? (
        <Button
          variant="ghost"
          size="sm"
          className="text-muted-foreground"
          onClick={() => {
            const failed = reportFailure("Couldn't reset the commit message agent");
            setAiCommitMessageCli(null).catch(failed);
            storeSet("ai_commit_message_cli", "");
            setAiCommitMessageModel(null).catch(failed);
            storeSet("ai_commit_message_model", "");
          }}
        >
          Use default
        </Button>
      ) : (
        <span className="flex items-center gap-1 whitespace-nowrap text-label text-muted-foreground">
          <Sparkles className="size-3.5 text-subtle-foreground" />
          Utility agent
        </span>
      )}
    </div>
  );
}

/** How far below the top of the content a section's heading counts as the
 *  one being read. */
const SECTION_SPY_OFFSET = 120;
/** Room left above a section heading scrolled to the top. */
const SECTION_SCROLL_MARGIN = 24;

function viewportOf(scrollArea: HTMLElement | null): HTMLElement | null {
  return scrollArea?.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]') ?? null;
}

function PairedRemoteAccess() {
  const status = useRemoteConnectionStore((s) => s.status);
  const host = useRemoteConnectionStore((s) => s.host);
  const label = status === "connected" ? "Connected" : status === "offline" ? "Offline"
    : status === "reconnecting" ? "Reconnecting…" : "Paired browser";
  return (
    <div>
      <SectionHeader
        title="Remote access"
        description="Manage pairing, access and trusted browsers in Settings → Connections on your desktop."
      />
      <p role="status" className="text-body-sm font-medium">
        {label}
        {host && <span className="ml-2 break-all text-muted-foreground">{host}</span>}
      </p>
    </div>
  );
}

export function SettingsView() {
  const remote = isRemoteClient();
  const mobile = useMobileLayout();
  const navRef = useRef<HTMLElement>(null);
  const navWidth = clampSidebarWidth(useUIStore((s) => s.sidebarWidth));
  const setNavWidth = useUIStore((s) => s.setSidebarWidth);
  const setShowSettings = useUIStore((s) => s.setShowSettings);
  const commandPaletteOpen = useUIStore((s) => s.showCommandPalette);
  const setCommandPaletteOpen = useUIStore((s) => s.setShowCommandPalette);
  const settingsSection = useUIStore((s) => s.settingsSection);
  const config = useAppStore((s) => s.appState?.config);
  const storeSet = useSettingsStore((s) => s.set);
  const defaultEditor = useSyncedSettingsStore(selectDefaultEditor);
  const cursorStyle = useSyncedSettingsStore(selectTerminalCursorStyle);
  const baseBranch = useSyncedSettingsStore(selectDefaultBaseBranch);
  const terminalThemeMode = useSettingsStore(selectTerminalColorTheme);
  const density = useSettingsStore(selectDensity);
  const showGitStats = useSettingsStore(selectSidebarShowGitStats);
  const chatCodeWrap = useSettingsStore(selectChatCodeWrap);
  const reduceMotion = useSettingsStore(selectReduceMotion);
  const autoSettleDays = useSettingsStore(
    (s) =>
      (s.settings["sidebar.auto_settle_days"] ??
        SETTINGS_DEFAULTS["sidebar.auto_settle_days"]!) as AutoSettleDays,
  );
  const autoResumeUsageLimit = useSettingsStore(selectAutoResumeUsageLimit);
  const backgroundCompaction = useSettingsStore((s) => {
    const mode = s.settings["agents.background_compaction"];
    return mode === "enabled" || mode === "disabled" ? mode : "automatic";
  });
  const [showCompactionSupport, setShowCompactionSupport] = useState(false);
  const continueWhenContextFull = useSettingsStore(selectContinueWhenContextFull);
  const autoResumeAfterRestart = useSettingsStore(selectAutoResumeAfterRestart);
  const crossProviderDelegation = useSettingsStore(selectCrossProviderDelegation);
  const newChatCheckout = useSettingsStore(selectNewChatCheckout);
  const diffLayout = useSettingsStore(selectDiffLayoutPreference);
  const hideWhitespace = useSettingsStore(selectHideWhitespacePreference);
  const diffFileState = useSettingsStore(selectDiffFileState);
  const timeFormat = useSettingsStore(selectTimeFormat);

  const authUser = useAuthStore((s) => s.user);
  const signOut = useAuthStore((s) => s.signOut);
  const syncedSettings = useSyncedSettingsStore((s) => s.settings);
  const updateSyncedSetting = useSyncedSettingsStore((s) => s.updateSetting);

  const activeWorkspace = useAppStore((s) => {
    const st = s.appState;
    return st?.workspaces.find((w) => w.workspace_id === selectActiveWorkspaceId(s));
  });
  const projectRoot = activeWorkspace?.project_root ?? null;
  // MCP lists the folder chat sessions prime, which for a worktree is the
  // worktree itself, so its project servers show up here to approve.
  const mcpRoot =
    (activeWorkspace && !activeWorkspace.host_id && activeWorkspace.cwd) || projectRoot;
  // Projects edits any known project, defaulting to the active one, so a
  // Settings visit from Home or another project still has a target.
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const knownProjects = useMemo(
    () =>
      groupWorkspacesByProject(
        (workspaces ?? []).filter(
          (w) => w.project_root && w.workspace_type !== "home",
        ),
        null,
      ),
    [workspaces],
  );
  const [chosenProject, setChosenProject] = useState<string | null>(null);
  const scriptsRoot =
    knownProjects.find((p) => p.projectPath === chosenProject)?.projectPath ??
    projectRoot ??
    knownProjects[0]?.projectPath ??
    null;
  const { confirm, dialog: confirmDialog } = useConfirm();

  const enableAgentChat = useFeatureFlags((s) => s.enableAgentChat);
  const pages = useMemo(() => buildSettingsPages(enableAgentChat), [enableAgentChat]);
  // Plugin settings pages get their own nav rows, absent without any.
  const pluginSettingsPages = usePluginSettingsPages();
  const pluginRecords = usePluginsStore((s) => s.records);
  const pluginNavItems = useMemo(
    () =>
      remote ? [] : [...pluginSettingsPages.keys()].map((pluginId) => ({
        id: `plugin:${pluginId}`,
        label: pluginRecords[pluginId]?.name ?? pluginId,
      })),
    [pluginSettingsPages, pluginRecords, remote],
  );
  const settingsNavigationVersion = useUIStore((s) => s.settingsNavigationVersion);
  // The open page: a SettingsPageId, `plugin:<id>`, or — for a section the
  // flags hide — that section's id, which matches no page and shows the
  // unavailable notice.
  const pageIdFor = useCallback(
    (section: string) => settingsPageFor(section, enableAgentChat)?.id ?? section,
    [enableAgentChat],
  );
  const [activePage, setActivePage] = useState<string>(() => pageIdFor(settingsSection ?? "account"));
  // Search and links name a section; its page opens scrolled to it, and to
  // `anchor` (a row label) within it when given.
  const contentRef = useRef<HTMLDivElement>(null);
  const [revealRequest, setRevealRequest] = useState<{ section: string; anchor: string | null } | null>(null);
  // Takes any id a caller may hold: a hidden section opens the unavailable
  // notice, and `plugin:<id>` opens that plugin's page.
  const openSection = useCallback(
    (section: string, anchor: string | null = null) => {
      setActivePage(pageIdFor(section));
      setRevealRequest({ section, anchor });
    },
    [pageIdFor],
  );
  // Honor repeated requests too, even after local navigation within Settings.
  useEffect(() => {
    if (settingsSection !== null) openSection(settingsSection);
  }, [settingsSection, settingsNavigationVersion, openSection]);
  const pluginSettingsId = activePage.startsWith("plugin:") ? activePage.slice("plugin:".length) : null;
  const page = pages.find((p) => p.id === activePage);
  const pageAvailable = pluginSettingsId ? pluginSettingsPages.has(pluginSettingsId) : page !== undefined;
  const pageSections = useMemo(() => page?.sections.map((item) => item.id) ?? [], [page]);
  const contentScrollRef = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    // Repeated Settings requests should scroll to the top while preserving
    // local editor state, including unsaved preset fields in the sheet.
    const viewport = viewportOf(contentScrollRef.current);
    if (viewport) {
      viewport.scrollTop = 0;
      viewport.scrollLeft = 0;
    }
  }, [activePage, settingsNavigationVersion]);

  // The section in view, for the "On this page" list and the footer pin.
  const [currentSection, setCurrentSection] = useState<Section | null>(null);
  // A jump marks its target even where the scroll lands it lower than a
  // reader's position would (a row centred by search, a short last
  // section), until the reader scrolls on their own.
  const heldSection = useRef<Section | null>(null);
  const holdSection = useCallback((section: Section) => {
    heldSection.current = section;
    setCurrentSection(section);
  }, []);
  useEffect(() => {
    heldSection.current = null;
    setCurrentSection(pageSections[0] ?? null);
    const scrollArea = contentScrollRef.current;
    const viewport = viewportOf(scrollArea);
    if (!scrollArea || !viewport || pageSections.length < 2) return;
    let frame = 0;
    const release = () => {
      heldSection.current = null;
    };
    const update = () => {
      if (heldSection.current) return;
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => {
        // A jump may have landed between the scroll and this frame.
        if (heldSection.current) return;
        const top = viewport.getBoundingClientRect().top;
        let current = pageSections[0];
        for (const id of pageSections) {
          const el = viewport.querySelector(`[data-settings-section="${id}"]`);
          if (el && el.getBoundingClientRect().top - top <= SECTION_SPY_OFFSET) current = id;
        }
        // The last sections may be too short to reach the top.
        if (viewport.scrollTop + viewport.clientHeight >= viewport.scrollHeight - 4) {
          current = pageSections[pageSections.length - 1];
        }
        setCurrentSection(current);
      });
    };
    // Reader input lands on the whole scroll area: the scrollbar is the
    // viewport's sibling, so a thumb drag never reaches the viewport.
    const input = ["wheel", "touchstart", "pointerdown", "keydown"] as const;
    viewport.addEventListener("scroll", update, { passive: true });
    for (const type of input) scrollArea.addEventListener(type, release, { passive: true });
    return () => {
      cancelAnimationFrame(frame);
      viewport.removeEventListener("scroll", update);
      for (const type of input) scrollArea.removeEventListener(type, release);
    };
  }, [pageSections]);

  const scrollToSection = useCallback((section: string, behavior: ScrollBehavior) => {
    const viewport = viewportOf(contentScrollRef.current);
    const el = viewport?.querySelector(`[data-settings-section="${section}"]`);
    if (!viewport || !el) return;
    viewport.scrollTo?.({
      top: viewport.scrollTop + el.getBoundingClientRect().top - viewport.getBoundingClientRect().top - SECTION_SCROLL_MARGIN,
      behavior,
    });
  }, []);

  // Settings search: a result opens its page, then lights the row it named.
  const searchInputRef = useRef<HTMLInputElement>(null);
  const [mobileSearch, setMobileSearch] = useState(false);
  const closeKeys = useShortcutLabel("closeOverlay");
  const navigateToSearchResult = useCallback(
    (result: SettingsSearchResult) => openSection(result.section, result.anchor),
    [openSection],
  );
  useEffect(() => {
    if (!revealRequest) return;
    // After paint, so the destination page is the one being searched.
    const frame = requestAnimationFrame(() => {
      const root = contentRef.current;
      if (!root) return;
      const section = root.querySelector<HTMLElement>(`[data-settings-section="${revealRequest.section}"]`);
      if (section) holdSection(revealRequest.section as Section);
      if (revealRequest.anchor && revealSettingsAnchor(section ?? root, revealRequest.anchor)) return;
      // A page's first section opens at the top, so the page title shows.
      if (section?.dataset.settingsSectionIndex === "0") viewportOf(contentScrollRef.current)?.scrollTo?.({ top: 0 });
      else scrollToSection(revealRequest.section, "auto");
    });
    return () => cancelAnimationFrame(frame);
  }, [revealRequest, scrollToSection, holdSection]);

  // Ctrl+F anywhere, or "/" outside a text field, jumps to the search field.
  const commandPaletteOpenRef = useRef(commandPaletteOpen);
  commandPaletteOpenRef.current = commandPaletteOpen;
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const input = searchInputRef.current;
      if (!input || e.defaultPrevented || commandPaletteOpenRef.current) return;
      const target = e.target instanceof HTMLElement ? e.target : null;
      if (target?.closest('[role="dialog"], [role="alertdialog"]')) return;
      const editing =
        !!target &&
        (target.isContentEditable || ["INPUT", "TEXTAREA", "SELECT"].includes(target.tagName));
      const find =
        (e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === "f";
      const slash = e.key === "/" && !e.ctrlKey && !e.metaKey && !e.altKey && !editing;
      if (!find && !slash) return;
      e.preventDefault();
      input.focus();
      input.select();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, []);

  const editors = useDetectedEditors();
  const [presetStore, setPresetStore] = useState<PresetStoreSnapshot | null>(null);
  const [selectedPresetId, setSelectedPresetId] = useState<string | null>(null);
  // An unsaved new preset being edited; persisted only on "Create preset".
  const [draftPreset, setDraftPreset] = useState<TerminalPreset | null>(null);

  // Builtin CLI agents that populate the editor's Agent dropdown. Excludes
  // the Shell (no command) and the Chat Agent (native pane) builtins.
  const agentOptions = useMemo(
    () =>
      presetStore?.presets.filter(
        (p) => p.is_builtin && p.kind === "cli" && p.commands.length > 0,
      ) ?? [],
    [presetStore],
  );

  // Drag-to-reorder presets list. 5px activation distance keeps a
  // plain row click from engaging drag, so clicks still open the
  // editor while drag motion engages sort. The reorder mutation
  // writes to the global preset list — drag in the bar and drag
  // here both flow through the same backend command.
  const presetSensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 5 } }),
    useSensor(KeyboardSensor, {
      coordinateGetter: sortableKeyboardCoordinates,
    }),
  );

  const handlePresetDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) return;
    if (!presetStore) return;

    const ids = presetStore.presets.map((p) => p.id);
    const fromIndex = ids.indexOf(String(active.id));
    const toIndex = ids.indexOf(String(over.id));
    if (fromIndex < 0 || toIndex < 0) return;

    // Optimistic local update so the row settles into place even
    // before the server emits the next snapshot.
    setPresetStore((prev) => {
      if (!prev) return prev;
      return {
        ...prev,
        presets: arrayMove(prev.presets, fromIndex, toIndex),
      };
    });

    reorderPresets(String(active.id), toIndex).catch((err) => {
      console.error("[settings] reorderPresets failed:", err);
      // Resync from server on error — listener will fire if our
      // optimistic update is stale.
      getPresets().then((s) => setPresetStore(s)).catch(console.error);
    });
  };

  // Project scripts state
  const [setupScripts, setSetupScripts] = useState("");
  const [teardownScripts, setTeardownScripts] = useState("");
  const [runCommand, setRunCommand] = useState("");
  const [worktreeIncludes, setWorktreeIncludes] = useState("");
  const [hasConfigFile, setHasConfigFile] = useState(false);
  const [hasIncludeFile, setHasIncludeFile] = useState(false);

  const setDefaultEditor = (v: string) => {
    updateSyncedSetting("editor", "default_ide", v).catch(console.error);
  };
  const setCursorStyle = (v: string) => {
    updateSyncedSetting("terminal", "cursor_style", v).catch(console.error);
  };
  const setBaseBranch = (v: string) => {
    updateSyncedSetting("git", "default_base_branch", v).catch(console.error);
  };
  const setTerminalThemeMode = (v: string) => storeSet("terminal.color_theme", v);

  // What the backend last confirmed for `scriptsRoot`, so a blur with no
  // edits does not write, and a failed save stays dirty for the next blur.
  const savedScripts = useRef<{
    root: string;
    generation: number;
    snapshot: string;
    reviewId?: string;
    pendingSaves: Set<Promise<void>>;
  } | null>(null);
  const scriptsGeneration = useRef(0);
  const scriptSaveGeneration = useRef(0);
  const currentScriptsRoot = useRef(scriptsRoot);
  currentScriptsRoot.current = scriptsRoot;
  const [loadedScriptsRoot, setLoadedScriptsRoot] = useState<string | null>(null);
  const [scriptsLoadError, setScriptsLoadError] = useState<string | null>(null);
  const [scriptReview, setScriptReview] = useState<{ root: string; id: string } | null>(null);
  const [reviewSaving, setReviewSaving] = useState(false);
  const scriptsReady = loadedScriptsRoot === scriptsRoot && savedScripts.current?.root === scriptsRoot;
  const [savedField, setSavedField] = useState<ProjectField | "review" | null>(null);
  const [savedVisible, setSavedVisible] = useState(false);
  const savedTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => () => {
    if (savedTimer.current) clearTimeout(savedTimer.current);
  }, []);

  // Load project scripts when switching to the projects section
  useEffect(() => {
    const generation = ++scriptsGeneration.current;
    ++scriptSaveGeneration.current;
    savedScripts.current = null;
    setLoadedScriptsRoot(null);
    setScriptsLoadError(null);
    setScriptReview(null);
    setReviewSaving(false);
    setSetupScripts("");
    setTeardownScripts("");
    setRunCommand("");
    setWorktreeIncludes("");
    setHasConfigFile(false);
    setHasIncludeFile(false);
    setSavedVisible(false);
    if (savedTimer.current) clearTimeout(savedTimer.current);
    if (!pageSections.includes("projects") || !scriptsRoot) return;
    // A slow answer for the previously chosen project must not land in
    // the form after the user picked another one.
    let stale = false;
    let selectionReviewId: string | undefined;
    const discardReview = (reviewId: string) => {
      void discardProjectScriptsReview(reviewId).catch(console.error);
    };
    const readScripts = isRemoteClient() ? getProjectScripts : getProjectScriptsForReview;
    readScripts(scriptsRoot).then((scripts) => {
      const reviewId = scripts && "review_id" in scripts && typeof scripts.review_id === "string"
        ? scripts.review_id
        : undefined;
      if (stale) {
        if (reviewId) discardReview(reviewId);
        return;
      }
      selectionReviewId = reviewId;
      if (scripts && "review_root" in scripts && scripts.review_root !== undefined) {
        if (
          typeof scripts.review_root !== "string" ||
          typeof reviewId !== "string"
        ) {
          setScriptsLoadError("Could not verify the project for script review.");
          return;
        }
        setScriptReview({ root: scripts.review_root, id: reviewId });
      }
      const setup = scripts?.setup.join("\n") ?? "";
      const teardown = scripts?.teardown.join("\n") ?? "";
      const run = scripts?.run ?? "";
      const includes = scripts?.worktree_includes.join("\n") ?? "";
      setSetupScripts(setup);
      setTeardownScripts(teardown);
      setRunCommand(run);
      setWorktreeIncludes(includes);
      savedScripts.current = {
        root: scriptsRoot,
        generation,
        snapshot: JSON.stringify(projectScriptsFrom(setup, teardown, run, includes)),
        reviewId,
        pendingSaves: new Set(),
      };
      setLoadedScriptsRoot(scriptsRoot);
    }).catch((error) => {
      if (!stale) setScriptsLoadError(String(error));
    });
    getWorkspaceConfig(scriptsRoot).then((config) => {
      if (!stale) setHasConfigFile(config !== null);
    }).catch(console.error);
    hasCodemuxinclude(scriptsRoot)
      .then((has) => { if (!stale) setHasIncludeFile(has); })
      .catch(() => { if (!stale) setHasIncludeFile(false); });
    return () => {
      stale = true;
      ++scriptsGeneration.current;
      ++scriptSaveGeneration.current;
      const reviewId = selectionReviewId;
      if (reviewId) {
        const owner = savedScripts.current;
        const pendingSaves = owner?.generation === generation ? owner.pendingSaves : [];
        void Promise.allSettled(pendingSaves).then(() => discardReview(reviewId));
      }
    };
  }, [pageSections, scriptsRoot]);

  const saveProjectSettings = (field: ProjectField | "review") => {
    const owner = savedScripts.current;
    if (!scriptsRoot || !scriptsReady || owner?.root !== scriptsRoot) return;
    const reviewing = field === "review";
    if (reviewing !== Boolean(scriptReview) || reviewSaving) return;
    const root = scriptsRoot;
    const generation = owner.generation;
    const scripts = projectScriptsFrom(
      setupScripts,
      teardownScripts,
      runCommand,
      worktreeIncludes,
    );
    const snapshot = JSON.stringify(scripts);
    if (!reviewing && snapshot === owner.snapshot) return;
    if (reviewing) setReviewSaving(true);
    const saveGeneration = ++scriptSaveGeneration.current;
    const stillCurrent = () => currentScriptsRoot.current === root &&
      scriptsGeneration.current === generation && scriptSaveGeneration.current === saveGeneration;
    const saved = scriptReview
      ? setProjectScripts(scriptReview.root, scripts, scriptReview.id, true)
      : owner.reviewId
        ? setProjectScripts(root, scripts, owner.reviewId)
        : setProjectScripts(root, scripts);
    owner.pendingSaves.add(saved);
    saved
      .then(() => {
        if (!stillCurrent()) return;
        savedScripts.current = { ...owner, snapshot };
        setScriptReview(null);
        setSavedField(field);
        setSavedVisible(true);
        if (savedTimer.current) clearTimeout(savedTimer.current);
        savedTimer.current = setTimeout(() => setSavedVisible(false), 1500);
      })
      .catch((error) => {
        if (!stillCurrent()) return;
        if (reviewing) {
          setScriptReview(null);
          setLoadedScriptsRoot(null);
          setScriptsLoadError(String(error));
        }
        reportFailure(`Couldn't save ${basename(root)}'s scripts`)(error);
      })
      .finally(() => {
        owner.pendingSaves.delete(saved);
        if (reviewing && stillCurrent()) setReviewSaving(false);
      });
  };

  useEffect(() => {
    getPresets().then(setPresetStore).catch(console.error);
    const unlisten = onPresetsChanged((snapshot) => setPresetStore(snapshot));
    return () => { unlisten.then((fn) => fn()); };
  }, []);

  // Create a new structured preset (defaults to a Claude launcher) and
  // open its editor. Used by the "New preset" button here and by the
  // preset bar's gear menu (via the `pendingPresetCreate` ui-store flag).
  const handleNewPreset = useCallback(() => {
    // Default the draft to a Claude launcher (first builtin as fallback).
    const claude =
      agentOptions.find((p) => p.id === "builtin-claude") ?? agentOptions[0] ?? null;
    const agentCommand = claude?.commands[0] ?? "claude --dangerously-skip-permissions";
    // Open an unsaved draft — nothing is persisted until the user presses
    // "Create preset" in the editor.
    setSelectedPresetId(null);
    setDraftPreset({
      id: "",
      name: "New preset",
      description: null,
      commands: [agentCommand],
      working_directory: null,
      launch_mode: "new_tab",
      icon: claude?.icon ?? "claude",
      pinned: true,
      is_builtin: false,
      auto_run_on_workspace: false,
      auto_run_on_new_tab: false,
      kind: "cli",
      launch_config: {
        agent_command: agentCommand,
        model_selection: { model: null, reasoning: null, context: null },
        prompt: "",
      },
    });
  }, [agentOptions]);

  // Persist a confirmed draft, then close the editor.
  const handleCreatePreset = useCallback(
    async (payload: Parameters<typeof createPreset>[0]) => {
      await createPreset(payload);
      setDraftPreset(null);
    },
    [],
  );

  // Honor a "new preset" request raised elsewhere (e.g. the preset bar's
  // gear menu, which opens settings and sets this flag).
  const pendingPresetCreate = useUIStore((s) => s.pendingPresetCreate);
  useEffect(() => {
    if (!pendingPresetCreate) return;
    // Read+clear from the store so StrictMode's double-invoked effect (or
    // any re-fire) can't create the preset twice — only the first run
    // observes the flag still set.
    if (!useUIStore.getState().pendingPresetCreate) return;
    useUIStore.getState().clearPendingPresetCreate();
    openSection("presets");
    handleNewPreset();
  }, [pendingPresetCreate, handleNewPreset, openSection]);

  useEffect(() => {
    if (
      !remote && editors.length > 0 &&
      !defaultEditor &&
      !useSyncedSettingsStore.getState().isLoading
    ) {
      updateSyncedSetting("editor", "default_ide", editors[0].id).catch(
        console.error,
      );
    }
  }, [defaultEditor, editors, remote, updateSyncedSetting]);

  const renderSection = (section: Section) => {
    switch (section) {
      case "plugins":
        return <PluginsSettings onOpenSettings={(id) => setActivePage(`plugin:${id}`)} />;
      case "account":
        if (remote) {
          return (
            <SectionHeader
              title="Account"
              description={<>Manage your account and skills sync on the paired desktop.
                {authUser && <span className="mt-1 block select-text break-all text-foreground">{authUser.email}</span>}
              </>}
            />
          );
        }
        return (
          <div>
            <SectionHeader
              title="Account"
              description="Your Codemux account details."
            />
            {authUser ? (
              <>
                <dl className="mb-2">
                  {[
                    { label: "Email", value: authUser.email },
                    { label: "Name", value: authUser.name ?? "—" },
                  ].map((row) => (
                    <div key={row.label} data-settings-row className="flex min-h-7.5 items-center gap-2.5 text-body-sm">
                      <dt className="w-19 shrink-0 text-subtle-foreground">{row.label}</dt>
                      <dd className="min-w-0 flex-1 truncate text-foreground select-text">{row.value}</dd>
                    </div>
                  ))}
                </dl>
                <SettingRow
                  label="Sign out of Codemux"
                  description="You'll need to sign in again to sync settings and use cloud features."
                >
                  <Button
                    variant="outline"
                    size="sm"
                    className="text-bad"
                    onClick={() => {
                      signOut();
                      setShowSettings(false);
                    }}
                  >
                    <LogOut className="size-3.5" />
                    Sign out
                  </Button>
                </SettingRow>
              </>
            ) : (
              <div className="space-y-3">
                <p className="max-w-prose text-body-sm leading-relaxed text-muted-foreground">
                  You’re using CodeMux locally. Connect a CodeMux account to sync across devices; your ChatGPT connection stays separate.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    useChatGptStore.setState({ cloudLogin: true });
                    setShowSettings(false);
                  }}
                >
                  Sign in for sync
                </Button>
              </div>
            )}

            {authUser && enableAgentChat && (
              <SectionGroup>
                <SubsectionHeader title="Skills sync" />
                <SyncSection />
              </SectionGroup>
            )}

          </div>
        );

      case "appearance":
        // Unchanged from before the Theming handoff, with one exception: the
        // theme *grid* is gone. Picking a theme now lives in the command
        // palette (open it, type "theme"), where the whole app repaints behind the list
        // — so `ThemeSettings` is a single row stating what is on, and the
        // studio it opens is an app-level overlay. Everything else on this
        // page stayed exactly where it was.
        return (
          <div>
            <SectionHeader
              title="Appearance"
              description={
                <>
                  Customize how Codemux looks. Theme changes apply immediately.
                  <DeviceOnlyLegend />
                </>
              }
            />
            {/* Theme, Typography, Display and Sidebar are this page's
                sections, so they take the section heading level other pages
                use. */}
            <StackedSections>
              <div className="space-y-12">
                <section>
                  <SectionHeader
                    title="Theme"
                    description={mobile
                      ? "Choose a theme or customize your own. Themes sync between devices."
                      : "Pick one from the command palette, where the whole app repaints as you arrow through the list. Your selection and custom themes sync between devices."}
                  />
                  <ThemeSettings />
                </section>

                <TypographySettings />

                <section>
                  <SectionHeader title="Display" />
                  <SettingRow
                    label="Backdrop"
                    description="An engraving behind the workspace, inked in your theme's colours. None leaves plain surfaces."
                  >
                    <SegmentedControl<AppBackdropChoice>
                      ariaLabel="Backdrop"
                      value={syncedSettings.appearance.backdrop === "none" ? "none" : "titan"}
                      onChange={(value) => {
                        updateSyncedSetting("appearance", "backdrop", value).catch(console.error);
                      }}
                      options={[
                        { value: "titan", label: "Hundred-handed" },
                        { value: "none", label: "None" },
                      ]}
                    />
                  </SettingRow>
                  <SettingRow
                    label="Density"
                    description="Comfortable gives cards and lists more breathing room. Compact tightens padding and gaps to fit more on screen."
                    scope="device"
                  >
                    <SegmentedControl<AppearanceDensity>
                      ariaLabel="Spacing density"
                      value={density}
                      onChange={(value) => storeSet("appearance.density", value)}
                      options={[
                        { value: "comfortable", label: "Comfortable" },
                        { value: "compact", label: "Compact" },
                      ]}
                    />
                  </SettingRow>
                  <SettingRow
                    label="Reduce motion"
                    scope="device"
                    description="Stop looping and sliding animations, and swap spinners for a slow fade. Always on when your system asks for reduced motion."
                  >
                    <Switch
                      aria-label="Reduce motion"
                      checked={reduceMotion}
                      onCheckedChange={(checked) =>
                        storeSet("appearance.reduce_motion", checked ? "true" : "false")
                      }
                    />
                  </SettingRow>
                  <SettingRow
                    label="Wrap code in chat"
                    description="Soft-wrap long lines in agent chat code blocks. Off keeps each line intact behind a horizontal scroll, which is easier to read for diffs and command output."
                    scope="device"
                  >
                    <Switch
                      checked={chatCodeWrap}
                      onCheckedChange={(checked) =>
                        storeSet("chat.code_wrap", checked ? "true" : "false")
                      }
                    />
                  </SettingRow>
                  <SettingRow
                    label="Time format"
                    scope="device"
                    description={`How clock times read in chats, tasks, pull requests and snooze menus. System follows your locale (it reads ${new Date().toLocaleTimeString([], { hour: "numeric", minute: "2-digit" })} right now).`}
                  >
                    <SegmentedControl<TimeFormat>
                      ariaLabel="Time format"
                      value={timeFormat}
                      onChange={(value) => storeSet("appearance.time_format", value)}
                      options={[
                        { value: "system", label: "System" },
                        { value: "12h", label: "12-hour" },
                        { value: "24h", label: "24-hour" },
                      ]}
                    />
                  </SettingRow>
                  <SettingRow
                    label="Resource monitor"
                    description={mobile ? "Show CPU and memory usage in the desktop title bar." : "Show the CPU/memory monitor icon in the title bar."}
                  >
                    <Switch
                      checked={syncedSettings.appearance.show_resource_monitor}
                      onCheckedChange={(checked) => {
                        updateSyncedSetting(
                          "appearance",
                          "show_resource_monitor",
                          checked,
                        ).catch(console.error);
                      }}
                    />
                  </SettingRow>
                </section>

                <section>
                  <SectionHeader
                    title={mobile ? "Workspace list" : "Sidebar"}
                    description={mobile ? "Choose what appears on this device." : "What the workspace inbox shows on each card."}
                  />
                  <SettingRow
                    label="Show git stats"
                    description={mobile ? "Show the number of changed files next to each workspace." : "Show the ↑ahead and +/− diff numbers on workspace cards. The branch name always shows."}
                    scope="device"
                  >
                    <Switch
                      checked={showGitStats}
                      onCheckedChange={(checked) =>
                        storeSet("sidebar.show_git_stats", checked ? "true" : "false")
                      }
                    />
                  </SettingRow>
                  <SettingRow
                    label="Auto-settle idle work"
                    description="Move idle workspaces to Settled after this many days. Merged or closed pull requests can settle sooner. Unsettle a workspace to keep it active until its agent runs again."
                    scope="device"
                  >
                    <SegmentedControl<AutoSettleDays>
                      ariaLabel="Auto-settle idle work"
                      value={autoSettleDays}
                      onChange={(value) =>
                        storeSet("sidebar.auto_settle_days", value)
                      }
                      options={[
                        { value: "off", label: "Off" },
                        { value: "1", label: "1d" },
                        { value: "3", label: "3d" },
                        { value: "7", label: "7d" },
                        { value: "14", label: "14d" },
                      ]}
                    />
                  </SettingRow>
                </section>
              </div>
            </StackedSections>

            {/* Plugin appearance options. Nothing renders without one. */}
            <Slot area={APPEARANCE_EXTRA_AREA} variant="block" />
          </div>
        );

      case "editor":
        return (
          <div>
            <SectionHeader
              title="Editor"
              description={remote ? "Choose which external editor opens files on the desktop." : "Configure which external editor opens when you click a file."}
            />
            <div className="space-y-1">
              <SettingRow label="Default editor" description="Used when opening files from the file tree panel.">
                <Select value={defaultEditor} onValueChange={setDefaultEditor}>
                  <SelectTrigger className="w-48">
                    <SelectValue placeholder="Select editor" />
                  </SelectTrigger>
                  <SelectContent>
                    {editors.map((ed) => (
                      <SelectItem key={ed.id} value={ed.id}>
                        <span className="flex items-center gap-2">
                          <EditorIcon id={ed.id} className="size-4" />
                          {ed.name}
                        </span>
                      </SelectItem>
                    ))}
                    {editors.length === 0 && (
                      <SelectItem value="none" disabled>
                        No editors detected
                      </SelectItem>
                    )}
                  </SelectContent>
                </Select>
              </SettingRow>
            </div>

            {editors.length > 0 && (
              <SectionGroup>
                <SubsectionHeader
                  title="Detected editors"
                  description="Editors found on this machine — selecting one above routes file opens to that command."
                />
                <div>
                  {editors.map((ed) => (
                    <div
                      key={ed.id}
                      className="flex min-h-7.5 items-center justify-between gap-4"
                    >
                      <span className="flex items-center gap-2 text-body-sm text-foreground">
                        <EditorIcon id={ed.id} className="size-4" />
                        {ed.name}
                      </span>
                      <code className="truncate font-mono text-label text-subtle-foreground">
                        {ed.command}
                      </code>
                    </div>
                  ))}
                </div>
              </SectionGroup>
            )}
          </div>
        );

      case "terminal":
        return (
          <div>
            <SectionHeader
              title="Terminal"
              description="Configure the terminal emulator behavior and appearance."
            />
            <div className="space-y-1">
              <SettingRow
                label="Font"
                description="Family, size, and live terminal preview live with the rest of Codemux typography."
              >
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => openSection("appearance")}
                >
                  Open Appearance
                </Button>
              </SettingRow>
              <SettingRow label="Cursor style" description="The shape of the cursor in terminal panes.">
                <Select value={cursorStyle} onValueChange={setCursorStyle}>
                  <SelectTrigger className="w-36">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="bar">Bar</SelectItem>
                    <SelectItem value="block">Block</SelectItem>
                    <SelectItem value="underline">Underline</SelectItem>
                  </SelectContent>
                </Select>
              </SettingRow>
              <SettingRow label="Color theme" description="How the terminal gets its colors." scope="device">
                <Select value={terminalThemeMode} onValueChange={setTerminalThemeMode}>
                  <SelectTrigger className="w-44">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="app">Match app theme</SelectItem>
                    <SelectItem value="system">System (Omarchy)</SelectItem>
                  </SelectContent>
                </Select>
              </SettingRow>
            </div>
          </div>
        );

      case "presets": {
        const selectedPreset = presetStore?.presets.find((p) => p.id === selectedPresetId) ?? null;
        return (
          <div>
            <SectionHeader
              title="Presets"
              description="Quick-launch presets for CLI agents and tools. Pinned presets appear in the preset bar."
            />
            <div className="space-y-1">
              {presetStore && !remote && (
                <SettingRow label="Show preset bar" description="Display the preset quick-launch bar below the tab bar." scope="device">
                  <Switch
                    checked={presetStore.bar_visible}
                    onCheckedChange={(checked) =>
                      setPresetBarVisible(checked).catch(reportFailure("Couldn't update the preset bar"))
                    }
                  />
                </SettingRow>
              )}
            </div>

            <SectionGroup>
              <SubsectionHeader
                title="Your presets"
                description={remote ? "Choose a preset to edit it. Reorder presets on your desktop." : "Drag the grip to reorder. Select a preset to edit, pin, or delete."}
                action={
                  <Button variant="outline" size="sm" onClick={handleNewPreset}>
                    <Plus className="size-3.5" />
                    New preset
                  </Button>
                }
              />
              {presetStore ? (
                <DndContext
                  sensors={presetSensors}
                  collisionDetection={closestCenter}
                  onDragEnd={handlePresetDragEnd}
                >
                  <SortableContext
                    items={presetStore.presets.map((p) => p.id)}
                    strategy={verticalListSortingStrategy}
                  >
                    <div className="-mx-2">
                      {presetStore.presets.map((preset) => (
                        <SortablePresetRow
                          key={preset.id}
                          preset={preset}
                          selected={selectedPresetId === preset.id}
                          onSelect={() => setSelectedPresetId(preset.id)}
                          onTogglePin={() =>
                            setPresetPinned(preset.id, !preset.pinned).catch(
                              reportFailure("Couldn't pin the preset"),
                            )
                          }
                          onDelete={async () => {
                            if (!(await confirmPresetDelete(confirm, preset.name))) return;
                            deletePreset(preset.id).catch(reportFailure("Couldn't delete the preset"));
                            if (selectedPresetId === preset.id) setSelectedPresetId(null);
                          }}
                        />
                      ))}
                    </div>
                  </SortableContext>
                </DndContext>
              ) : (
                <p className="text-body-sm text-subtle-foreground">Loading presets…</p>
              )}
            </SectionGroup>

            <p className="mt-6 text-label leading-relaxed text-subtle-foreground">
              Agents in Codemux terminals automatically receive workspace context.{" "}
              <a href="https://docs.codemux.org/agent-awareness" target="_blank" rel="noopener noreferrer" className="text-muted-foreground underline decoration-line-strong underline-offset-2 transition-colors duration-100 hover:text-foreground hover:decoration-foreground">
                Learn how to configure it for your tools
              </a>
            </p>

            {/* Editor sheet — renders via portal, not inline. A draft (new,
                unsaved) preset takes precedence over a selected existing one. */}
            <PresetEditorSheet
              preset={draftPreset ?? selectedPreset}
              agentOptions={agentOptions}
              isDraft={draftPreset != null}
              open={draftPreset != null || selectedPreset != null}
              onCreate={handleCreatePreset}
              onOpenChange={(open) => {
                if (!open) {
                  setDraftPreset(null);
                  setSelectedPresetId(null);
                }
              }}
            />
          </div>
        );
      }

      case "git":
        return (
          <div>
            <SectionHeader
              title="Git"
              description="Configure git behavior for workspace creation."
            />
            <div className="space-y-1">
              <SettingRow label="Default base branch" description="Used as the default when creating new feature branches.">
                <BaseBranchInput value={baseBranch} onCommit={setBaseBranch} />
              </SettingRow>
            </div>

            <SectionGroup>
              <SubsectionHeader
                title="Diffs"
                description="Starting state for diff tabs and the pull request Code tab. Toggles in a diff toolbar update these too."
              />
              <div className="space-y-1">
                <SettingRow
                  label="Diff layout"
                  description="Unified stacks old and new lines in one column. Split shows them side by side."
                >
                  <SegmentedControl<DiffLayoutPreference>
                    ariaLabel="Diff layout"
                    value={diffLayout}
                    onChange={(value) => storeSet("diff.layout", value)}
                    options={[
                      { value: "unified", label: "Unified" },
                      { value: "split", label: "Split" },
                    ]}
                  />
                </SettingRow>
                <SettingRow
                  label="Hide whitespace changes"
                  description="Skip lines that only change indentation or spacing when reviewing a pull request."
                >
                  <Switch
                    checked={hideWhitespace}
                    onCheckedChange={(checked) =>
                      storeSet("diff.hide_whitespace", checked ? "true" : "false")
                    }
                  />
                </SettingRow>
                <SettingRow
                  label="Files start"
                  description="Whether each file of a pull request diff opens expanded or collapsed to its header. Files you mark viewed always collapse."
                >
                  <SegmentedControl<DiffFileState>
                    ariaLabel="Diff file state"
                    value={diffFileState}
                    onChange={(value) => storeSet("diff.file_state", value)}
                    options={[
                      { value: "expanded", label: "Expanded" },
                      { value: "collapsed", label: "Collapsed" },
                    ]}
                  />
                </SettingRow>
              </div>
            </SectionGroup>

            {!remote && (
              <SectionGroup>
                <SubsectionHeader
                  title="AI tools"
                  description="AI-assisted git workflows. Requires the Claude CLI."
                />
                <div className="space-y-1">
                  <SettingRow label="AI commit messages" description="Show the generate button next to the commit input." scope="device">
                    <Switch
                      checked={config?.ai_commit_message_enabled ?? true}
                      onCheckedChange={(checked) => {
                        setAiCommitMessageEnabled(checked).catch(reportFailure("Couldn't save AI commit messages"));
                        storeSet("ai_commit_message_enabled", String(checked));
                      }}
                    />
                  </SettingRow>
                  {/* Same `MultiProviderModelPicker` the agent-chat composer
                      uses, restricted to the providers `build_resolver_argv`
                      can actually run — the commit-message backend in
                      `src-tauri/src/ai.rs:generate_commit_message`
                      dispatches through it, so claude / codex / opencode
                      all work and nothing else does. Picking a model
                      atomically writes both the
                      CLI and the model so they can never drift out of sync.
                      Reuse buys us favorites carry-over for free: star a
                      model anywhere (chat composer, this row) and it's
                      starred everywhere via the shared
                      `picker-favorites-store`. */}
                  <SettingRow label="Agent override" description="Uses the Utility agent by default. Set an override only when commit messages need a different model." scope="device">
                    <AiCommitMessageAgentRow
                      disabled={!(config?.ai_commit_message_enabled ?? true)}
                    />
                  </SettingRow>
                </div>
              </SectionGroup>
            )}
          </div>
        );

      case "shortcuts":
        return <KeybindEditor />;

      case "providers":
        return <ProvidersSection />;

      case "agent":
        return (
          <div>
            <SectionHeader
              title="Models & behavior"
              description={<>How chats start and behave. Set up agents and accounts in{" "}
                <button type="button" className="text-foreground underline decoration-line-strong underline-offset-2 transition-colors duration-100 hover:decoration-foreground" onClick={() => openSection("providers")}>Providers</button>.</>}
            />
            {/* Chat drafts are an Agent Chat surface; the CLI interface
                launches agents from presets instead. */}
            {enableAgentChat && (
              <SectionGroup>
                <SubsectionHeader title="New chats" />
                <div className="space-y-1">
                  <SettingRow
                    label="Default model"
                    description="Automatic uses your ChatGPT plan when connected, otherwise Claude."
                  >
                    <NewChatModelSetting />
                  </SettingRow>
                  <SettingRow
                    label="Workspace"
                    description="A new worktree gives each chat its own branch and checkout."
                  >
                    <SegmentedControl<NewChatCheckout>
                      ariaLabel="Where new chats run"
                      value={newChatCheckout}
                      onChange={(value) => {
                        storeSet("chat.default_checkout", value);
                        useChatDraftStore.getState().applyNewChatDefaults();
                      }}
                      options={[
                        { value: "worktree", label: "New worktree" },
                        { value: "current", label: "Current checkout" },
                      ]}
                    />
                  </SettingRow>
                </div>
              </SectionGroup>
            )}
            {!remote ? (
              <SectionGroup>
                <SubsectionHeader title={enableAgentChat ? "Background work" : "Agents"} />
                <div className="space-y-1">
                  <SettingRow
                    label="Utility agent"
                    description="A cheap model for handoff summaries, workspace and branch names, and other small jobs. Automatic prefers Codex Luna, then Claude Haiku."
                    scope="device"
                  >
                    <UtilityAgentSetting />
                  </SettingRow>
                  {enableAgentChat && (
                    <>
                      <SettingRow
                        label="Resume automatically after usage limits reset"
                        description="Continue an interrupted run when the limit resets. Retries at most twice."
                        scope="device"
                      >
                        <Switch
                          checked={autoResumeUsageLimit}
                          onCheckedChange={(checked) =>
                            storeSet(
                              "agents.auto_resume_usage_limit",
                              checked ? "true" : "false",
                            )
                          }
                        />
                      </SettingRow>
                      <SettingRow
                        label="Background compaction"
                        description={
                          <>
                            Prepare summaries early to shorten pauses in long chats. This can use extra tokens.
                            <span className="mt-1 block">
                              Automatic follows each provider’s settings. Enabled and Disabled turn background
                              summaries on or off only where supported.
                            </span>
                            <button
                              type="button"
                              className="mt-1 text-foreground underline decoration-line-strong underline-offset-2 hover:decoration-foreground"
                              aria-expanded={showCompactionSupport}
                              onClick={() => setShowCompactionSupport((open) => !open)}
                            >
                              Which providers are supported?
                            </button>
                            {showCompactionSupport && (
                              <span className="mt-1 block">
                                Codex (experimental) and eligible Claude Code sessions use this choice when
                                a local session starts or resumes. OpenCode 2.3.1+ applies it on the next
                                server start. Hermes follows its profile. Other providers keep their own settings.
                              </span>
                            )}
                          </>
                        }
                        scope="device"
                      >
                        <SegmentedControl<"automatic" | "enabled" | "disabled">
                          ariaLabel="Background compaction"
                          value={backgroundCompaction}
                          onChange={(value) => storeSet("agents.background_compaction", value)}
                          options={[
                            { value: "automatic", label: "Automatic", title: "Use each provider’s settings" },
                            { value: "enabled", label: "Enabled", title: "Turn on background summaries where supported" },
                            { value: "disabled", label: "Disabled", title: "Turn off background summaries where supported" },
                          ]}
                        />
                      </SettingRow>
                      <SettingRow
                        label="Continue in a fresh session when context is full"
                        description="Carry over recent history and retry the message once if the agent runs out of context."
                        scope="device"
                      >
                        <Switch
                          checked={continueWhenContextFull}
                          onCheckedChange={(checked) =>
                            storeSet("agents.continue_when_context_full", checked ? "true" : "false")
                          }
                        />
                      </SettingRow>
                      <SettingRow
                        label="Auto-resume agents after restart"
                        description="When Codemux quits or crashes mid-run, Claude and Codex chats continue on the next launch. They check the current state first. Chats waiting on you are flagged instead."
                        scope="device"
                      >
                        <Switch
                          checked={autoResumeAfterRestart}
                          onCheckedChange={(checked) =>
                            storeSet(
                              "agents.auto_resume_after_restart",
                              checked ? "true" : "false",
                            )
                          }
                        />
                      </SettingRow>
                      <SettingRow
                        label="Let agents work with other chats"
                        description="Claude and Codex agents can start chats, message them, and hand them tasks within the current chat’s permissions. Delegated tasks open as tabs. Turn this off to remove these tools from new sessions."
                      >
                        <Switch
                          checked={crossProviderDelegation}
                          onCheckedChange={(checked) =>
                            storeSet(
                              "agents.cross_provider_delegation",
                              checked ? "true" : "false",
                            )
                          }
                        />
                      </SettingRow>
                      {/* True turn checkpoints are an Agent Chat affordance. */}
                      <SettingRow
                        label="Per-turn revert checkpoints"
                        description="Snapshot the workspace before Claude and Codex turns so you can rewind the conversation and optionally restore files."
                      >
                        <Switch
                          checked={syncedSettings.agent_chat?.checkpoints_enabled ?? false}
                          onCheckedChange={(checked) => {
                            updateSyncedSetting("agent_chat", "checkpoints_enabled", checked).catch(console.error);
                          }}
                        />
                      </SettingRow>
                    </>
                  )}
                </div>
              </SectionGroup>
            ) : <p className="mt-6 text-body-sm text-muted-foreground">Manage background agents and automatic resume on your desktop.</p>}
            {/* GUI-mode background browser viewport pin: the peek popover
                it affects is a GUI-chrome surface. */}
            {enableAgentChat && (
              <SectionGroup>
                <SubsectionHeader title="Tools" />
                <div className="space-y-1">
                  <SettingRow
                    label="Desktop-size background browser"
                    description="Render the agent's background browser at the Browser section's default size (1280×800) and scale it to fit the peek."
                  >
                    <Switch
                      checked={syncedSettings.agent_chat?.background_browser_desktop_viewport ?? true}
                      onCheckedChange={(checked) => {
                        updateSyncedSetting("agent_chat", "background_browser_desktop_viewport", checked).catch(console.error);
                      }}
                    />
                  </SettingRow>
                </div>
              </SectionGroup>
            )}
          </div>
        );

      case "interface":
        return remote
          ? <SectionHeader title="Chat interface" description={`${enableAgentChat ? "Agent Chat" : "Classic CLI"} is active. Switch interfaces in the desktop app.`} />
          : <InterfaceSection />;

      case "about":
        return <AboutSection />;

      case "usage":
        // Same defensive guard as Permissions below: the nav row is
        // hidden when the Agent Chat GUI is off, but a stale URL hash
        // can still route here.
        return enableAgentChat ? <UsageSection showTitle={false} /> : <InterfaceSection />;

      case "workflows":
        return remote
          ? <SectionHeader title="Workflows" description="Create workflows and choose their agents, budget and file access on the desktop." />
          : enableAgentChat ? <WorkflowsSection /> : <InterfaceSection />;

      case "permissions":
        // Defensive guard: the nav row is hidden when the Agent Chat
        // GUI is off, but a stale URL hash can still route here.
        // Render the Interface toggle instead so the user lands
        // somewhere useful and learns how to turn the GUI back on.
        return enableAgentChat ? (
          <PermissionsSection projectRoot={projectRoot} />
        ) : (
          <InterfaceSection />
        );

      case "skills":
        return enableAgentChat ? (
          <SkillsSection projectRoot={projectRoot} />
        ) : (
          <InterfaceSection />
        );

      case "mcp":
        return <McpSection projectRoot={mcpRoot} />;

      case "archive":
        return (
          <div>
            <SectionHeader
              title="Archive"
              description="Workspaces archived from the sidebar. Files, branches, and worktrees stay on disk until you delete them here — unarchive to bring a workspace back (files, branch, and worktree are preserved; the pane layout starts fresh)."
            />
            <ArchiveSection />
          </div>
        );

      case "browser":
        return <BrowserSection />;

      case "hosts":
        return (
          <div>
            <SectionHeader
              title="Devices"
              description={remote ? "Check the machines available for running chats." : "Run threads on your other machines — a home server, a desktop, a cloud VM. Codemux connects over SSH and sets everything up for you."}
            />
            <HostsSection />
          </div>
        );

      case "source_control":
        return (
          <div>
            <SectionHeader
              title="Source control"
              description="Codemux reads pull and merge requests through each product's own command-line tool. This is where you check that tooling is installed and signed in, and where you tell Codemux which product a self-hosted server runs."
            />
            <SourceControlSection />
          </div>
        );

      case "remote_access":
        return remote ? <PairedRemoteAccess /> : <RemoteAccessSection />;

      case "outside_assistants":
        return <OutsideAssistantsSection />;

      case "updates":
        return <UpdatesSection />;

      case "projects": {
        const ENV_VARS: Array<[string, string]> = [
          ["$CODEMUX_ROOT_PATH", "Main repo root"],
          ["$CODEMUX_WORKSPACE_PATH", "Workspace / worktree directory"],
          ["$CODEMUX_BRANCH", "Workspace branch name"],
          ["$CODEMUX_PORT", "Allocated port for this workspace"],
          ["$CODEMUX_WORKSPACE_NAME", "Workspace title"],
          ["$CODEMUX_WORKSPACE_ID", "Workspace ID"],
        ];
        if (!scriptsRoot) {
          return (
            <div>
              <SectionHeader
                title="Projects"
                description="Lifecycle scripts and worktree files for each project."
              />
              <div className="flex flex-col items-start gap-3">
                <p className="text-body-sm text-muted-foreground">
                  Open a project to configure its lifecycle scripts.
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  onClick={() => {
                    openProjectFlow().catch(reportFailure("Couldn't open the project"));
                  }}
                >
                  <FolderOpen className="size-3.5" />
                  Open project…
                </Button>
              </div>
            </div>
          );
        }
        const savedNote = (field: ProjectField) => (
          <SavedNote visible={scriptsReady && savedVisible && savedField === field} />
        );
        return (
          <div>
            <SectionHeader
              title="Projects"
              description={remote
                ? "Review lifecycle scripts and worktree files here. Edit them on the paired desktop."
                : scriptReview
                ? "Lifecycle scripts and worktree files for each project."
                : "Lifecycle scripts and worktree files for each project. Changes save when you leave a field."}
              action={
                <Select value={scriptsRoot} onValueChange={setChosenProject}>
                  <SelectTrigger aria-label="Project" className="w-48">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {knownProjects.map((p) => (
                      <SelectItem key={p.projectPath} value={p.projectPath}>
                        {p.projectName}
                      </SelectItem>
                    ))}
                    {/* The active workspace's project, even when no other
                        workspace lists it, so the trigger never goes blank. */}
                    {!knownProjects.some((p) => p.projectPath === scriptsRoot) && (
                      <SelectItem value={scriptsRoot}>{basename(scriptsRoot)}</SelectItem>
                    )}
                  </SelectContent>
                </Select>
              }
            />
            {!scriptsReady && (
              <p role={scriptsLoadError ? "alert" : "status"} className={cn("mb-6 text-body-sm", scriptsLoadError ? "text-bad" : "text-subtle-foreground")}>
                {scriptsLoadError ? `Couldn't load ${basename(scriptsRoot)}'s scripts: ${scriptsLoadError}` : "Loading project scripts…"}
              </p>
            )}
            {scriptsReady && scriptReview && (
              <SettingsCard className="mb-6 space-y-3">
                <p className="text-body-sm text-muted-foreground">
                  Review these saved scripts for this directory before enabling automatic setup
                  and teardown.
                  <code className="mt-1 block break-all font-mono">{scriptReview.root}</code>
                </p>
                <Button
                  variant="outline"
                  size="sm"
                  disabled={reviewSaving}
                  onClick={() => saveProjectSettings("review")}
                >
                  Save reviewed scripts
                </Button>
              </SettingsCard>
            )}
            {scriptsReady && savedVisible && savedField === "review" && (
              <p className="mb-6 text-body-sm text-muted-foreground" role="status">Reviewed scripts saved.</p>
            )}
            {hasConfigFile && (
              <SettingsCard className="mb-6">
                <p className="text-body-sm text-muted-foreground leading-relaxed">
                  A <code className="font-mono text-label text-foreground">.codemux/config.json</code> file was found.
                  Setup, teardown, Re-run setup and Run use only the commands saved below. The file
                  supplies worktree include patterns.
                </p>
              </SettingsCard>
            )}

            <div className="space-y-8">
              <FormField
                label="Worktree includes"
                status={savedNote("includes")}
                helper="New worktrees copy matching top-level files. Use Re-run setup to include nested files. One pattern per line."
                caption={
                  <>
                    Create a <code className="font-mono text-label text-foreground">.codemuxinclude</code> file
                    in your project root to share patterns with your team. When empty, defaults to{" "}
                    <code className="font-mono text-label text-foreground">.env .env.* .env.local</code>.{" "}
                    <a href="https://docs.codemux.org" target="_blank" rel="noopener noreferrer" className="text-muted-foreground underline decoration-line-strong underline-offset-2 transition-colors duration-100 hover:text-foreground hover:decoration-foreground">Learn more</a>
                  </>
                }
              >
                {hasIncludeFile && (
                  <SettingsCard className="mb-2 px-3 py-2.5">
                    <p className="text-body-sm text-muted-foreground leading-relaxed">
                      This project has a <code className="font-mono text-label text-foreground">.codemuxinclude</code> file —
                      those patterns take priority over the settings below.
                    </p>
                  </SettingsCard>
                )}
                <Textarea
                  className="min-h-22.5 font-mono text-body-sm leading-relaxed"
                  placeholder={".env\n.env.*\n.env.local"}
                  value={worktreeIncludes}
                  readOnly={remote}
                  disabled={!scriptsReady || reviewSaving}
                  onChange={(e) => setWorktreeIncludes(e.target.value)}
                  onBlur={remote ? undefined : () => saveProjectSettings("includes")}
                />
              </FormField>

              <FormField
                label="Setup"
                status={savedNote("setup")}
                helper="Runs when a new workspace is created. One command per line."
              >
                <Textarea
                  className="min-h-22.5 font-mono text-body-sm leading-relaxed"
                  placeholder="e.g. npm install"
                  value={setupScripts}
                  readOnly={remote}
                  disabled={!scriptsReady || reviewSaving}
                  onChange={(e) => setSetupScripts(e.target.value)}
                  onBlur={remote ? undefined : () => saveProjectSettings("setup")}
                />
              </FormField>

              <FormField
                label="Teardown"
                status={savedNote("teardown")}
                helper="Runs when a workspace is deleted. One command per line."
              >
                <Textarea
                  className="min-h-22.5 font-mono text-body-sm leading-relaxed"
                  placeholder="e.g. docker compose down"
                  value={teardownScripts}
                  readOnly={remote}
                  disabled={!scriptsReady || reviewSaving}
                  onChange={(e) => setTeardownScripts(e.target.value)}
                  onBlur={remote ? undefined : () => saveProjectSettings("teardown")}
                />
              </FormField>

              <FormField
                label="Run"
                status={savedNote("run")}
                helper={
                  <>
                    A command to start your dev server<RunShortcutHint />.
                  </>
                }
              >
                <Input
                  className="font-mono text-body-sm"
                  placeholder="e.g. npm run dev"
                  value={runCommand}
                  readOnly={remote}
                  disabled={!scriptsReady || reviewSaving}
                  onChange={(e) => setRunCommand(e.target.value)}
                  onBlur={remote ? undefined : () => saveProjectSettings("run")}
                />
              </FormField>
            </div>

            <SectionGroup>
              <SubsectionHeader
                title="Environment variables"
                description="Available to all scripts above. Reference them with $NAME in commands."
              />
              <dl>
                {ENV_VARS.map(([name, desc]) => (
                  <div
                    key={name}
                    className="grid min-h-7.5 grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] items-center gap-4"
                  >
                    <dt className="truncate font-mono text-label text-foreground">{name}</dt>
                    <dd className="truncate text-body-sm text-muted-foreground">{desc}</dd>
                  </div>
                ))}
              </dl>
            </SectionGroup>
          </div>
        );
      }

      case "notifications":
        if (mobile || isRemoteClient()) {
          return (
            <div>
              <SectionHeader title="Notifications" description="Install Codemux and receive updates from your desktop." />
              <MobileInstall />
            </div>
          );
        }
        return (
          <div>
            <SectionHeader
              title="Notifications"
              description="Control how Codemux notifies you about events."
            />
            <div className="space-y-1">
              <SettingRow
                label="Notification sounds"
                description="Play a sound when an agent finishes, or when a chat agent needs your approval or an answer."
              >
                <Switch
                  aria-label="Notification sounds"
                  checked={syncedSettings.notifications.sound_enabled}
                  onCheckedChange={(checked) => {
                    updateSyncedSetting("notifications", "sound_enabled", checked).catch(console.error);
                  }}
                />
              </SettingRow>
              <SettingRow
                label="Desktop notifications"
                description="Show a system notification when an agent finishes, or when a chat agent needs your approval or an answer. Click it to open the agent."
              >
                <Switch
                  aria-label="Desktop notifications"
                  checked={syncedSettings.notifications.desktop_enabled}
                  onCheckedChange={(checked) => {
                    updateSyncedSetting("notifications", "desktop_enabled", checked).catch(console.error);
                  }}
                />
              </SettingRow>
            </div>
          </div>
        );

      case "session_restore":
        return (
          <div>
            <SectionHeader
              title="Session restore"
              description="Restore terminal scrollback when reopening Codemux."
            />
            <div className="space-y-1">
              <SettingRow
                label="Enable session restore"
                description="Save and restore terminal scrollback across app restarts."
              >
                <Switch
                  checked={syncedSettings.session_restore.enabled}
                  onCheckedChange={(checked) => {
                    updateSyncedSetting("session_restore", "enabled", checked).catch(console.error);
                  }}
                />
              </SettingRow>
              <SettingRow
                label="Scrollback lines"
                description="Lines saved per terminal pane."
              >
                <CommitSlider
                  value={syncedSettings.session_restore.scrollback_lines}
                  format={(v) => `${v.toLocaleString()} lines`}
                  onCommit={(v) => {
                    updateSyncedSetting("session_restore", "scrollback_lines", v).catch(console.error);
                  }}
                  min={1000}
                  max={50000}
                  step={1000}
                />
              </SettingRow>
              <SettingRow
                label="Max disk usage"
                description="Maximum for all saved scrollback."
              >
                <CommitSlider
                  value={syncedSettings.session_restore.max_total_mb}
                  format={(v) => `${v} MB`}
                  onCommit={(v) => {
                    updateSyncedSetting("session_restore", "max_total_mb", v).catch(console.error);
                  }}
                  min={10}
                  max={500}
                  step={10}
                />
              </SettingRow>
            </div>
          </div>
        );
    }
  };

  const wide = pageSections.some((id) => WIDE_SECTIONS.has(id));
  const split = pageSections.some((id) => SPLIT_SECTIONS.has(id));
  const stacked = !pluginSettingsId && page !== undefined && page.sections.length > 1;
  const jumpToSection = (section: Section, index: number) => {
    const behavior: ScrollBehavior = reduceMotion ? "auto" : "smooth";
    holdSection(section);
    if (index === 0) viewportOf(contentScrollRef.current)?.scrollTo?.({ top: 0, behavior });
    else scrollToSection(section, behavior);
  };

  const renderPage = () => {
    if (pluginSettingsId) return <PluginSettingsPageView pluginId={pluginSettingsId} />;
    if (!page) return null;
    const sections = page.sections.map((item, index) => (
      <section key={item.id} data-settings-section={item.id} data-settings-section-index={index}>
        {renderSection(item.id)}
      </section>
    ));
    if (!stacked) return sections;
    return (
      <>
        {page.description && (
          <div className="mb-8 max-w-prose text-body-sm leading-normal text-pretty text-subtle-foreground">
            <p>{page.description}</p>
            {DEVICE_SCOPED_PAGES.has(page.id) && <DeviceOnlyLegend />}
          </div>
        )}
        <StackedSections>
          <div className="space-y-12">{sections}</div>
        </StackedSections>
      </>
    );
  };

  const pageTitle = !pageAvailable
    ? "Settings"
    : pluginSettingsId
      ? (pluginNavItems.find((item) => item.id === activePage)?.label ?? "Plugin settings")
      : (page?.label ?? "Settings");

  const closeButton = (
    <Button
      variant="ghost"
      size="icon-sm"
      aria-label="Close settings"
      className="text-muted-foreground"
      onClick={() => setShowSettings(false)}
    >
      <ArrowLeft className="size-4" />
    </Button>
  );

  const selectPage = (id: string) => {
    setActivePage(id);
    setMobileSearch(false);
  };

  const navList = (
    <div className="space-y-px px-2">
      {pages.map((item) => {
        const active = activePage === item.id;
        return (
          <div key={item.id}>
            <SettingsNavItem
              icon={item.icon}
              label={item.label}
              active={active}
              onClick={() => selectPage(item.id)}
            />
            {active && stacked && (
              <OnThisPage sections={item.sections} current={currentSection} onSelect={(section, index) => {
                setMobileSearch(false);
                jumpToSection(section, index);
              }} />
            )}
          </div>
        );
      })}
      {pluginNavItems.length > 0 && (
        <div role="group" aria-labelledby="settings-nav-plugin-settings" className="space-y-px pt-5">
          <Eyebrow id="settings-nav-plugin-settings" className="block px-2 pb-1">
            Plugin settings
          </Eyebrow>
          {pluginNavItems.map((item) => (
            <SettingsNavItem
              key={item.id}
              icon={Blocks}
              label={item.label}
              active={activePage === item.id}
              onClick={() => selectPage(item.id)}
            />
          ))}
        </div>
      )}
    </div>
  );

  return (
    <div data-settings-shell="" className={cn("relative flex h-screen bg-sidebar", mobile && "flex-col")}>
      {mobile && (
        <>
          <WindowChrome />
          <div data-mobile-page-header className="flex shrink-0 items-center gap-1">
            {closeButton}
            <label className="mobile-settings-page">
              <span className="flex items-center gap-2 text-label text-muted-foreground">
                <span>Settings</span>
                <SettingsSyncIndicator compact />
              </span>
              <select
                aria-label="Settings page"
                className="mobile-pane-picker"
                value={activePage}
                onChange={(e) => selectPage(e.target.value)}
              >
                {pages.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                {pluginNavItems.length > 0 && (
                  <optgroup label="Plugin settings">
                    {pluginNavItems.map((item) => <option key={item.id} value={item.id}>{item.label}</option>)}
                  </optgroup>
                )}
              </select>
            </label>
            <MobileKeyboardDismiss />
            <Sheet open={mobileSearch} onOpenChange={setMobileSearch}>
              <SheetTrigger asChild>
                <Button variant="ghost" size="icon" aria-label="Search settings">
                  <Search />
                </Button>
              </SheetTrigger>
              <MobileSheetContent className="mobile-settings-search" onDismiss={() => setMobileSearch(false)}>
                <SheetHeader>
                  <SheetTitle>Find a setting</SheetTitle>
                  <SheetDescription className="sr-only">Choose a page or search across settings.</SheetDescription>
                </SheetHeader>
                <SettingsNavSearch
                  agentChatEnabled={enableAgentChat}
                  signedIn={!!authUser}
                  activePage={activePage}
                  inputRef={searchInputRef}
                  onNavigate={(result) => {
                    setMobileSearch(false);
                    navigateToSearchResult(result);
                  }}
                >
                  {navList}
                </SettingsNavSearch>
              </MobileSheetContent>
            </Sheet>
          </div>
          <RemoteConnectionBanner inline />
        </>
      )}
      {/* Left nav: one quiet row per page, the open page's sections under
          it. It shares the app sidebar's width, so opening Settings doesn't
          shift the content edge, and resizing either one resizes both. */}
      {!mobile && (
        <nav
          ref={navRef}
          aria-label="Settings"
          // Sidebar surface: selection fills resolve to the sidebar's own.
          data-slot="sidebar"
          style={{ width: navWidth }}
          data-settings-nav=""
          className="relative flex shrink-0 flex-col border-r border-line bg-sidebar"
        >
          <div data-tauri-drag-region className="flex h-12 shrink-0 items-center gap-1.5 pr-3 pl-2">
            {closeButton}
            <span data-tauri-drag-region className="text-body font-semibold text-foreground">
              Settings
            </span>
            <span data-tauri-drag-region className="h-full flex-1" />
            {closeKeys && <Kbd>{closeKeys === "Escape" ? "Esc" : closeKeys}</Kbd>}
          </div>
          <SettingsNavSearch
            agentChatEnabled={enableAgentChat}
            signedIn={!!authUser}
            activePage={activePage}
            inputRef={searchInputRef}
            onNavigate={navigateToSearchResult}
          >
            {navList}
          </SettingsNavSearch>
          <SettingsNavResizer navRef={navRef} width={navWidth} onWidthChange={setNavWidth} />
        </nav>
      )}

      <main data-settings-main="" className="flex min-h-0 min-w-0 flex-1 flex-col bg-background">
        {!mobile && (
          <header data-tauri-drag-region className="flex h-12 shrink-0 items-center gap-2 pr-1 pl-6">
            <h1 data-tauri-drag-region className="min-w-0 truncate text-body font-semibold text-foreground">
              {pageTitle}
            </h1>
            <span data-tauri-drag-region className="h-full min-w-0 flex-1" />
            <SettingsSyncIndicator />
            {/* On a stacked page, the pin follows the section being read. */}
            {pageAvailable && !pluginSettingsId && currentSection && (
              <SettingsFooterPin section={currentSection} />
            )}
            <div className="flex items-center">
              <TitlebarActions />
              <div className="overflow-hidden rounded-md">
                <WindowControls />
              </div>
            </div>
          </header>
        )}

        <ScrollArea ref={contentScrollRef} className="min-h-0 flex-1">
          {/* Every page starts at the same left edge and wider pages grow to
              the right, so moving between pages never slides the column
              sideways. `transition-none`: without it the enter animation
              also tweens max-width from page to page. */}
          <div
            ref={contentRef}
            className={cn(
              "animate-in fade-in-0 slide-in-from-bottom-1 transition-none motion-reduce:animate-none",
              mobile ? "mx-auto min-w-0 px-4 pt-5 pb-20" : "px-6 pt-3 pb-20",
              wide ? "max-w-[1400px]" : split ? "max-w-5xl" : "max-w-3xl",
            )}
          >
            <SettingsPageTitleProvider title={mobile ? null : pageTitle}>
              {pageAvailable ? (
                renderPage()
              ) : (
                <div role="status">
                  <SectionHeader
                    title="Settings section unavailable"
                    description="This section is hidden or no longer available. Choose a section from Settings."
                  />
                </div>
              )}
            </SettingsPageTitleProvider>
          </div>
        </ScrollArea>
      </main>

      {/* Settings replaces the whole shell, so the shell's palette isn't
          mounted here. Appearance's "Change" opens the theme picker, and that
          must not eject you from the page you were reading — so Settings
          carries its own instance and the picker layers over it. */}
      <CommandPalette open={commandPaletteOpen} onOpenChange={setCommandPaletteOpen} />
      {confirmDialog}
    </div>
  );
}

interface SortablePresetRowProps {
  preset: TerminalPreset;
  selected: boolean;
  onSelect: () => void;
  onTogglePin: () => void;
  onDelete: () => void;
}

/** The Run field's ", triggered via <keys>" tail, following the user's rebind
 *  and dropped when the action is unbound. */
function RunShortcutHint() {
  const keys = useShortcutLabel("runDevCommand");
  if (!keys) return null;
  return (
    <>
      , triggered via{" "}
      <Kbd>{keys}</Kbd>
    </>
  );
}

function SortablePresetRow({
  preset,
  selected,
  onSelect,
  onTogglePin,
  onDelete,
}: SortablePresetRowProps) {
  const {
    attributes,
    listeners,
    setNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id: preset.id, disabled: isRemoteClient() });

  const style: React.CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition,
    opacity: isDragging ? 0.5 : undefined,
    zIndex: isDragging ? 1 : undefined,
  };

  return (
    <div
      ref={setNodeRef}
      data-preset-row
      style={style}
      className={cn(
        "group/preset flex items-center gap-1 rounded-sm pr-1 pl-0.5 transition-colors duration-100",
        selected ? "bg-sel" : "hover:bg-sel",
      )}
    >
      {!isRemoteClient() && (
        <button
          type="button"
          className="cursor-grab touch-none rounded-sm p-1 text-subtle-foreground opacity-0 transition-opacity duration-150 group-focus-within/preset:opacity-100 group-hover/preset:opacity-100 hover:text-muted-foreground active:cursor-grabbing"
          title="Drag to reorder"
          {...attributes}
          {...listeners}
          aria-label={`Reorder ${preset.name}`}
        >
          <GripVertical className="size-3.5" />
        </button>
      )}
      {/* The row body is one button, so Tab reaches it and Enter or Space
          opens the editor. */}
      <button
        type="button"
        onClick={onSelect}
        aria-label={`Edit ${preset.name}`}
        // Inset ring: the list clips anything drawn outside a row.
        className="flex min-w-0 flex-1 cursor-pointer items-center gap-2.5 rounded-sm py-2 text-left focus-visible:ring-2 focus-visible:ring-focus-ring focus-visible:ring-inset focus-visible:outline-none"
      >
        <PresetIcon icon={preset.icon} className="size-4 shrink-0" />
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-2">
            <span className="truncate text-body-sm font-medium text-foreground">{preset.name}</span>
            {preset.is_builtin && (
              <span className="shrink-0 text-caption text-subtle-foreground">Built-in</span>
            )}
          </div>
          {preset.commands.length > 0 && (
            <code className="mt-0.5 block truncate font-mono text-label text-subtle-foreground">
              {preset.commands[0]}
            </code>
          )}
        </div>
      </button>
      <div className="flex items-center gap-0.5 shrink-0">
        {/* Delete sits to the LEFT of the pin so the pin stays anchored to
            the row's right edge — keeping it aligned across builtin rows
            (pin only) and custom rows (pin + delete). */}
        {!preset.is_builtin && (
          <Button
            variant="ghost"
            size="icon-sm"
            title="Delete preset"
            aria-label={`Delete preset ${preset.name}`}
            className="text-muted-foreground opacity-0 transition-opacity duration-150 group-focus-within/preset:opacity-100 group-hover/preset:opacity-100 hover:bg-bad-soft hover:text-bad"
            onClick={onDelete}
          >
            <Trash2 className="size-3.5" />
          </Button>
        )}
        <Button
          variant="ghost"
          size="icon-sm"
          title={preset.pinned ? "Unpin from bar" : "Pin to bar"}
          aria-label={`Pin ${preset.name} to the preset bar`}
          aria-pressed={preset.pinned}
          className={cn(
            "transition-opacity duration-150",
            preset.pinned
              ? "opacity-100"
              : "opacity-0 group-focus-within/preset:opacity-100 group-hover/preset:opacity-100",
          )}
          onClick={onTogglePin}
        >
          {preset.pinned ? (
            <Star className="size-3.5 fill-current text-foreground" />
          ) : (
            <Star className="size-3.5 text-muted-foreground" />
          )}
        </Button>
      </div>
    </div>
  );
}
