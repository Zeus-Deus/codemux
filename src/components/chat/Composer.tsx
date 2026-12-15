import { useWorkflowsAvailable } from "@/components/workflows/use-workflows-available";
import { COMPOSER_CARD } from "./composer-surface";
import { useWorkflowSettings } from "@/lib/workflows/workflow-settings";
import { usePopupArrowNavigation } from "./use-popup-arrow-navigation";
import { useRemoteConnectionStore } from "@/remote/remote-connection-store";
import { deliveryForTurn, MESSAGE_DELIVERY_OPTIONS, parseMessageDelivery, STEERING_UNAVAILABLE, withMessageDelivery } from "@/lib/agent-chat/message-delivery";
import { usePluginComposerActions, usePluginComposerBinding } from "@/contrib/react/composer-plugins";
import { Slot } from "@/contrib/react/slot";
import { COMPOSER_ACCESSORY_AREA, COMPOSER_FOOTER_AREA } from "@/sdk/areas";
import {
  BookOpen,
  Bug,
  CircleCheck,
  CircleDot,
  File as FileIcon,
  FolderOpen,
  GitMerge,
  GitPullRequest,
  GitPullRequestClosed,
  GitPullRequestDraft,
  Image as ImageIcon,
  ListTodo,
  MessageCircleQuestion,
  MessagesSquare,
  Network,
  RotateCw,
  Server,
  Settings,
  SquareSlash,
} from "lucide-react";
import { Fragment, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";

import { basename } from "@/lib/path";
import { relativeTime } from "@/lib/relative-time";
import { cn } from "@/lib/utils";
import { resolveProvider } from "@/lib/source-control";
import { segmentDraftHighlight } from "@/lib/agent-chat/attachment-tokens";
import { retryImageStaging } from "@/lib/agent-chat/image-staging";
import {
  buildCommandRegistry,
  parseLeadingCommand,
} from "@/lib/agent-chat/command-tokens";
import {
  ATTACHMENT_HARD_LIMIT,
  SESSION_ATTACHMENT_LIMIT,
} from "@/lib/agent-chat/attachment-limits";
import {
  compactSessionPreview,
  removeSessionMentionToken,
  sessionMentionTitle,
  sessionMentionToken,
  sessionProviderLabel,
} from "@/lib/agent-chat/session-mentions";
import { parseSqliteTimestamp } from "@/lib/agent-chat/session-history";
import { useAppStore } from "@/stores/app-store";
import { useCustomAcpThread } from "@/hooks/use-custom-acp-thread";
import { useCustomAcp } from "@/stores/custom-acp-store";
import {
  askModeDescription,
  DEBUG_MODE_DESCRIPTION,
  isChatModeSupported,
} from "@/lib/agent-chat/mode-compatibility";
import { buildSkillCommands } from "@/lib/agent-chat/skill-commands";
import { skillsForProvider } from "@/lib/agent-chat/skill-tokens";
import {
  buildModeCommands,
  buildModelCommand,
  buildProviderCommands,
  buildSubcommandItems,
  buildWorkflowCommand,
  buildSideChatCommand,
  filterCommandMenuItems,
  filterSlashItems,
  findMentionAtCursor,
  findSlashArgAtCursor,
  findSlashContextAtCursor,
  slashArgumentPlaceholder,
  nextModeInCycle,
  parseMentionQuery,
  type MentionAnchor,
  type SlashAnchor,
  type SlashCommandItem,
} from "@/lib/agent-chat/slash-commands";
import type { Attachment, ChatMode } from "@/stores/agent-chat-store";
import {
  catalogueFollowsSession,
  selectProviderCommands,
  useProviderCommandsStore,
} from "@/stores/provider-commands-store";
import {
  selectActiveSkills,
  useSkillsStore,
} from "@/stores/skills-store";
import {
  getGithubIssueByPath,
  getGithubPrByPath,
  agentChatListSessionMentions,
  listGithubIssuesByPath,
  listMcpServers,
  listProjectFiles,
  listProjectFolders,
  listPullRequests,
  MCP_CODEMUX_SELF_ID,
  pasteClipboardImage,
  startSkillsWatcher,
  type AgentChatSessionMention,
  type McpServerConfig,
} from "@/tauri/commands";
import { Switch } from "@/components/ui/switch";
import { useMcpRuntime } from "@/hooks/use-mcp-runtime";
import { useMcpStore } from "@/stores/mcp-store";
import { IssuePickerPanel } from "@/components/github/issue-picker";
import { PrPickerPanel } from "@/components/github/pr-picker";
import type { ContextUsageSnapshot } from "@/tauri/events";
import type {
  AgentChatProviderKind,
  ChatModelInfo,
  FileMatch,
  FolderMatch,
  GitHubIssue,
  PermissionModeOption,
  PullRequestInfo,
} from "@/tauri/types";

import { AttachmentChip, AttachmentGroup } from "./AttachmentChip";
import { HooksManager } from "./HooksManager";
import { ProviderCommandsDialog } from "./ProviderCommandsDialog";
import { useUIStore } from "@/stores/ui-store";
import { ComposerCommandMenu } from "./ComposerCommandMenu";
import { ComposerFooter } from "./ComposerFooter";
import { contextReadoutText } from "./ContextUsageMeter";
import { ModeTab, type ActivePillMode } from "./pickers/ModeTab";
import { PermissionModePicker } from "./pickers/PermissionModePicker";
import { StoreSlashCommandPopup } from "./SlashCommandPopup";
import { usePopupHighlightSelector, usePopupHighlightStore } from "./popup-highlight-store";
import { CHAT_COLUMN_INNER, CHAT_COLUMN_OUTER } from "./chat-column";
import { COMPOSER_OVERLAY_CARD } from "./composer-overlay";
import { interruptUnlessClaimed, isInterruptKey } from "./composer-interrupt";
import { Sheet } from "@/components/ui/sheet";
import { MobilePickerContent } from "@/components/mobile/mobile-sheet";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { useSoftwareKeyboardOpen } from "@/hooks/use-software-keyboard";
import { isTouchScreen } from "@/lib/focus-return";
import { useResolvedKeybinds } from "@/hooks/use-resolved-keybinds";
import { matchesKeyCombo } from "@/lib/keybind-utils";
import { sideChatSupported, sideChatUnavailableMessage } from "@/lib/agent-chat/side-chat";
import { withBtwPrefix } from "@/lib/agent-chat/side-chat-launch";
import { toast } from "@/lib/toast";

const EMPTY_ATTACHMENTS: Attachment[] = [];
const EMPTY_FILE_MATCHES: FileMatch[] = [];
const EMPTY_FOLDER_MATCHES: FolderMatch[] = [];
const EMPTY_ISSUE_MATCHES: GitHubIssue[] = [];
const EMPTY_PR_MATCHES: PullRequestInfo[] = [];
const EMPTY_SESSION_MATCHES: AgentChatSessionMention[] = [];
const BARE_MENTION_SESSION_ROWS = 3;
const MENTION_FETCH_DEBOUNCE_MS = 100;
const MENTION_FETCH_LIMIT = 20;
const ATTACH_BROWSE_LIMIT = 30;
const ATTACHMENT_SOFT_LIMIT = 10;

type AttachSubmode =
  | "main"
  | "file"
  | "folder"
  | "issue"
  | "pr"
  | "mcp"
  | "session";

const ATTACH_TITLE: Record<AttachSubmode, string> = {
  main: "Add to chat",
  file: "Attach a file",
  folder: "Attach a folder",
  session: "Attach a chat",
  issue: "GitHub issues",
  pr: "Pull requests",
  mcp: "MCP servers",
};

interface Props {
  draft: string;
  readOnly?: boolean;
  cwd: string | null;
  provider: AgentChatProviderKind;
  model: string | null;
  permissionMode: string | null;
  effort: string | null;
  contextWindow: string | null;
  serviceTier?: string;
  activeModel: ChatModelInfo | null;
  effortLabelMap: Record<string, string>;
  permissionModes: PermissionModeOption[] | null;
  ultrathinkInBodyText: boolean;
  streaming: boolean;
  supportsSteering?: boolean;
  autoQueue?: boolean;
  sending?: boolean;
  interrupted?: boolean;
  onContinueRun?: () => void;
  sessionReady: boolean;
  sessionAwaitingIntent?: boolean;
  configurationReady?: boolean;
  showProviderPicker: boolean;
  isDraft?: boolean;
  focusOnMount?: boolean;
  placeholderOverride?: string;
  hasActiveGoal?: boolean;
  mode: ChatMode;
  errorMessage?: string | null;
  noticeMessage?: string | null;
  noticeAction?: { label: string; onClick: () => void };
  showStopButton?: boolean;
  zone1Override?: React.ReactNode;
  belowComposerSlot?: React.ReactNode;
  stripSlot?: React.ReactNode;
  onSteerNextQueued?: () => boolean;
  onEditLastQueued?: () => boolean;
  /** Present while the composer edits the text of a queued message. */
  onCancelQueueEdit?: () => void;
  submitWhenEmpty?: boolean;
  minTextareaPx?: number;
  paneDragActive?: boolean;
  contextUsage?: ContextUsageSnapshot | null;
  contextUsageSeedMaxTokens?: number | null;
  contextUsageProviderLabel?: string | null;
  stagedAttachments?: Attachment[];
  onRemoveAttachment?: (attachmentId: string) => void;
  onToggleExpandPr?: (attachmentId: string) => void;
  onAttachFile?: (match: FileMatch) => void;
  onAttachFolder?: (match: FolderMatch) => void;
  onAttachIssue?: (issue: GitHubIssue) => void;
  onAttachPr?: (pr: PullRequestInfo) => void;
  onAttachSession?: (session: AgentChatSessionMention) => void;
  onDelegateTask?: () => void;
  workflowsAvailable?: boolean;
  onAttachImage?: (file: File) => void | Promise<void>;
  modelSupportsImages?: boolean;
  repoSupported?: boolean | null;
  providerCliInstalled?: boolean | null;
  providerAuthenticated?: boolean | null;
  providerKind?: string | null;
  workspaceId?: string | null;
  threadId?: string | null;
  onDraftChange: (draft: string) => void;
  onSubmit: () => void;
  onBackgroundSubmit?: () => void;
  onStop: () => void;
  onProviderModelChange: (
    provider: AgentChatProviderKind,
    model: string | null,
  ) => void;
  onModelChange: (model: string) => void;
  onPermissionModeChange: (mode: string) => void;
  onEffortChange: (effort: string) => void;
  onContextWindowChange: (value: string) => void;
  onServiceTierChange?: (serviceTier: string) => void;
  onModeActivate: (mode: ActivePillMode) => void;
  onModeRemove: () => void;
}

const MAX_ROWS_APPROX_PX = 20 + 10 * 20;

export const MIN_TEXTAREA_PX = 72;

export const OPEN_TEXTAREA_PX = 46;

const NARROW_BELOW_PX = 400;

export function isNarrowComposer(boxWidth: number): boolean {
  return boxWidth < NARROW_BELOW_PX;
}

export const FOOTER_MIN_GAP_PX = 48;

export const FOOTER_MIN_GAP_EXPANDED_PX = 8;

export function footerMinGapFor(boxWidth: number, gapFloorPx = 0): number {
  if (!isNarrowComposer(boxWidth)) return FOOTER_MIN_GAP_PX;
  return Math.max(FOOTER_MIN_GAP_EXPANDED_PX, gapFloorPx + 4);
}

export interface ComposerFooterLadder {
  leafModelLabel: boolean;
  accessIconOnly: boolean;
  effortIconOnly: boolean;
  modelIconOnly: boolean;
  configInMenu: boolean;
}

export const FOOTER_COMPACT_STEPS = 5;

export function composerFooterLadder(level: number): ComposerFooterLadder {
  return {
    leafModelLabel: level >= 1,
    accessIconOnly: level >= 2,
    effortIconOnly: level >= 3,
    modelIconOnly: level >= 4,
    configInMenu: level >= 5,
  };
}

export interface FooterFit {
  key: string;
  level: number;
  fitWidths: number[];
}

export function nextFooterFit(
  prev: FooterFit,
  key: string,
  pillWidth: number,
  gapWidth: number,
  minGap = FOOTER_MIN_GAP_PX,
  steps = FOOTER_COMPACT_STEPS,
): FooterFit {
  if (prev.key !== key) return { key, level: 0, fitWidths: [] };
  if (gapWidth < minGap && prev.level < steps) {
    return {
      key,
      level: prev.level + 1,
      fitWidths: [...prev.fitWidths, pillWidth + minGap - gapWidth],
    };
  }
  if (prev.level > 0 && pillWidth >= prev.fitWidths[prev.level - 1]) {
    return {
      key,
      level: prev.level - 1,
      fitWidths: prev.fitWidths.slice(0, -1),
    };
  }
  return prev;
}

const MODE_CYCLE_SHORTCUT = { MODES: "Shift+Tab" } as const;

export function Composer({
  draft,
  readOnly = false,
  cwd,
  provider,
  model,
  permissionMode,
  effort,
  contextWindow,
  serviceTier = "default",
  activeModel,
  effortLabelMap,
  permissionModes,
  ultrathinkInBodyText,
  streaming,
  supportsSteering = false,
  autoQueue = false,
  sending = false,
  interrupted = false,
  onContinueRun,
  sessionReady,
  sessionAwaitingIntent = false,
  configurationReady = true,
  showProviderPicker,
  isDraft = false,
  focusOnMount = false,
  placeholderOverride,
  hasActiveGoal = false,
  mode,
  errorMessage = null,
  noticeMessage = null,
  noticeAction,
  showStopButton = true,
  zone1Override,
  belowComposerSlot,
  stripSlot,
  onSteerNextQueued,
  onEditLastQueued,
  onCancelQueueEdit,
  submitWhenEmpty = false,
  minTextareaPx,
  paneDragActive = false,
  contextUsage = null,
  contextUsageSeedMaxTokens = null,
  contextUsageProviderLabel = null,
  stagedAttachments = EMPTY_ATTACHMENTS,
  onRemoveAttachment,
  onToggleExpandPr,
  onAttachFile,
  onAttachFolder,
  onAttachIssue,
  onAttachPr,
  onAttachSession,
  onDelegateTask,
  onAttachImage,
  modelSupportsImages = false,
  repoSupported = null,
  providerCliInstalled = null,
  providerAuthenticated = null,
  providerKind = null,
  workspaceId = null,
  threadId = null,
  onDraftChange,
  onSubmit,
  onBackgroundSubmit,
  onStop,
  onProviderModelChange,
  onModelChange,
  onPermissionModeChange,
  onEffortChange,
  onContextWindowChange,
  onServiceTierChange = () => {},
  onModeActivate,
  onModeRemove,
  workflowsAvailable: workflowsAvailableOverride,
}: Props) {
  const connectionStatus = useRemoteConnectionStore(s => s.status);
  const remoteDisconnected = connectionStatus === "offline" || connectionStatus === "reconnecting";
  const workspaceWorkflowsAvailable = useWorkflowsAvailable(workspaceId);
  const workflowsAvailable = workflowsAvailableOverride ?? workspaceWorkflowsAvailable;
  const workflowButton = useWorkflowSettings().composerButton;
  const workflowsOpen = useUIStore((state) => workspaceId ? state.rightPanelTabs[workspaceId] === "workflows" : false);
  const customAgentsAllowed = useAppStore(s => {
    const workspace = s.appState?.workspaces.find(w => w.workspace_id === workspaceId);
    return !workspace?.attach_only && workspace?.host_id == null;
  });
  const acp = useCustomAcpThread(threadId, provider === "acp" && customAgentsAllowed);
  if (provider === "acp") {
    modelSupportsImages = acp.catalog?.supports_images ?? false;
    if (!acp.ready || !modelSupportsImages) onAttachImage = undefined;
    permissionModes = [];
  }
  const unsupportedAcpImages = provider === "acp" && !acp.catalog?.supports_images && stagedAttachments.some(a => a.kind === "image");
  const configurationEnabled = (sessionReady || (provider === "acp" && sessionAwaitingIntent)) && configurationReady && !acp.busy && !acp.loading;
  const scProvider = resolveProvider(providerKind);
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const pluginComposer = usePluginComposerBinding(workspaceId, threadId, draft, onDraftChange, textareaRef);
  const pluginActions = usePluginComposerActions(pluginComposer);
  const mirrorRef = useRef<HTMLDivElement | null>(null);
  const imageInputRef = useRef<HTMLInputElement | null>(null);

  useEffect(() => {
    if (!focusOnMount || isTouchScreen()) return;
    textareaRef.current?.focus({ preventScroll: true });
  }, [focusOnMount]);

  // Native field sizing grows and shrinks during normal layout. Older
  // WebKit needs a scrollHeight measurement, including when a hidden
  // composer becomes visible or the phone rotates.
  const nativeSizing = typeof CSS !== "undefined" && CSS.supports?.("field-sizing", "content");
  const resizeTextarea = useCallback(() => {
    const el = textareaRef.current;
    if (!el || nativeSizing) return;
    el.style.height = "auto";
    const height = el.scrollHeight;
    if (height) el.style.height = `${Math.min(height, MAX_ROWS_APPROX_PX)}px`;
    if (mirrorRef.current) mirrorRef.current.scrollTop = el.scrollTop;
  }, [nativeSizing]);
  useLayoutEffect(resizeTextarea, [draft, resizeTextarea]);
  useEffect(() => {
    const el = textareaRef.current;
    if (!el || nativeSizing || typeof ResizeObserver === "undefined") return;
    let previousWidth = 0;
    const observer = new ResizeObserver(([entry]) => {
      const width = entry.contentRect.width;
      if (width === previousWidth) return;
      previousWidth = width;
      if (width) resizeTextarea();
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [nativeSizing, resizeTextarea]);

  const handleTextareaScroll = useCallback(() => {
    const ta = textareaRef.current;
    const mirror = mirrorRef.current;
    if (!ta || !mirror) return;
    mirror.scrollTop = ta.scrollTop;
  }, []);

  const [slashAnchor, setSlashAnchor] = useState<SlashAnchor | null>(null);
  const [caret, setCaret] = useState<{ value: string; atEnd: boolean } | null>(
    null,
  );
  const recordCaret = useCallback((el: HTMLTextAreaElement) => {
    const value = el.value;
    const atEnd =
      el.selectionStart === value.length && el.selectionEnd === value.length;
    setCaret((prev) =>
      prev && prev.value === value && prev.atEnd === atEnd
        ? prev
        : { value, atEnd },
    );
  }, []);
  const slashHighlight = usePopupHighlightStore();
  const slashHasHighlight = usePopupHighlightSelector(slashHighlight, (id) => id !== null);
  const composingRef = useRef(false);

  const [mentionAnchor, setMentionAnchor] = useState<MentionAnchor | null>(null);
  const mentionHighlight = usePopupHighlightStore();
  const mentionChatHighlight = usePopupHighlightSelector(mentionHighlight, (id) =>
    id?.startsWith("session:") ? id : null,
  );
  const mentionHighlightPinnedRef = useRef(false);
  const [fileMatches, setFileMatches] = useState<FileMatch[]>(EMPTY_FILE_MATCHES);
  const [mentionIssueMatches, setMentionIssueMatches] = useState<GitHubIssue[]>(
    EMPTY_ISSUE_MATCHES,
  );
  const [mentionPrMatches, setMentionPrMatches] = useState<PullRequestInfo[]>(
    EMPTY_PR_MATCHES,
  );
  const [mentionSessionMatches, setMentionSessionMatches] = useState<
    AgentChatSessionMention[]
  >(EMPTY_SESSION_MATCHES);
  const [mentionSessionsLoading, setMentionSessionsLoading] = useState(false);
  const [mentionSessionsError, setMentionSessionsError] = useState<string | null>(
    null,
  );
  const mentionOpen = mentionAnchor !== null;
  const mentionQuery = mentionAnchor?.query ?? "";
  const parsedMention = useMemo(
    () => parseMentionQuery(mentionQuery),
    [mentionQuery],
  );

  const mobileLayout = useMobileLayout();
  const mobileQueueEdit = mobileLayout && !!onCancelQueueEdit;
  const [attachOpen, setAttachOpen] = useState(false);
  const [attachSubmode, setAttachSubmode] = useState<AttachSubmode>("main");
  const [attachQuery, setAttachQuery] = useState("");
  const [attachFileMatches, setAttachFileMatches] = useState<FileMatch[]>(
    EMPTY_FILE_MATCHES,
  );
  const [attachFolderMatches, setAttachFolderMatches] = useState<FolderMatch[]>(
    EMPTY_FOLDER_MATCHES,
  );
  const [attachSessionMatches, setAttachSessionMatches] = useState<
    AgentChatSessionMention[]
  >(EMPTY_SESSION_MATCHES);
  const [attachSessionsLoading, setAttachSessionsLoading] = useState(false);

  const [attachMcpServers, setAttachMcpServers] = useState<
    McpServerConfig[]
  >([]);
  const { runtimes: mcpRuntimes } = useMcpRuntime();
  const mcpDisabledIds = useMcpStore((s) => s.disabledIds);
  const mcpToggleDisabled = useMcpStore((s) => s.toggleDisabled);

  const modeCommands = useMemo(
    () =>
      buildModeCommands({
        activeMode: mode,
        onActivate: onModeActivate,
        onDeactivate: onModeRemove,
      }).map((item) => ({
        ...item,
        description: item.id === "mode:ask"
          ? askModeDescription(provider, sessionProviderLabel(provider))
          : item.description,
        disabled:
          item.disabled ||
          !configurationEnabled ||
          (item.id === "mode:plan" && !isChatModeSupported(provider, "plan")) ||
          (item.id === "mode:debug" && !isChatModeSupported(provider, "debug")),
      })),
    [
      mode,
      onModeActivate,
      onModeRemove,
      configurationEnabled,
      provider,
    ],
  );

  const [modelPickerOpenSignal, setModelPickerOpenSignal] = useState(0);
  const [permissionPickerOpenSignal, setPermissionPickerOpenSignal] = useState(0);
  const configInMenuRef = useRef(false);
  const [hooksOpen, setHooksOpen] = useState(false);
  const [helpOpen, setHelpOpen] = useState(false);
  const modelCommand = useMemo(
    () => ({
      ...buildModelCommand({
        onOpen: () => setModelPickerOpenSignal((n) => n + 1),
      }),
      disabled: !configurationEnabled,
    }),
    [configurationEnabled],
  );

  const workflowCommand = useMemo(
    () => buildWorkflowCommand({ available: workflowsAvailable }),
    [workflowsAvailable],
  );

  const sideChatCommand = useMemo(
    () => buildSideChatCommand({
      supported: sideChatSupported(provider),
      providerLabel: sessionProviderLabel(provider),
    }),
    [provider],
  );

  // ─── Skills (Cursor-style inline tokens) ─────────────────────────
  // Lazy-load on first popup open. Picking a skill expands the typed
  // `/<query>` to the full `/<skill-name>` in the textarea — the slash
  // command stays as literal text, syntax-highlighted by the mirror
  // overlay below. At send time the parent parses the text into stable
  // skill ids; the backend revalidates and invokes them for the provider.
  // `selectActiveSkills` already filters out disabled ids — Composer
  // never sees disabled skills, so highlight + picker + send-time
  // injection all stay consistent.
  const discoveredSkills = useSkillsStore(
    useMemo(() => (s) => selectActiveSkills(s, cwd ?? null), [cwd]),
  );
  const skills = useMemo(
    () => skillsForProvider(discoveredSkills, provider),
    [discoveredSkills, provider],
  );
  const loadSkills = useSkillsStore((s) => s.loadSkills);
  const skillsGeneration = useSkillsStore((s) => s.cacheGeneration);
  const includePluginSkills = useSkillsStore((s) => s.includePlugins);
  const skillsLoading = useSkillsStore((s) => s.loading);
  const skillsLoaded = useSkillsStore((s) => s.loaded);
  const skillsError = useSkillsStore((s) => s.error);
  const skillAdapterError = useSkillsStore((s) => s.adapterErrors.find((error) => error.provider === provider)?.message);

  const providerCommandsEntry = useProviderCommandsStore(
    useMemo(() => selectProviderCommands(provider, cwd, threadId), [provider, cwd, threadId]),
  );
  const loadProviderCommands = useProviderCommandsStore(
    (s) => s.loadCommands,
  );

  const reservedCommandNames = useMemo(() => {
    const names = new Set<string>([
      "plan",
      "ask",
      "debug",
      "default",
      "model",
      "refresh",
      "mcp",
      "permissions",
      "help", "skills", "settings", "usage",
      "workflow",
      "btw",
      ...MESSAGE_DELIVERY_OPTIONS.map((option) => option.value),
    ]);
    if (provider === "codex") names.add("hooks");
    return names;
  }, [provider]);

  const skillItems = useMemo(
    () => buildSkillCommands({
      providerCommands: [...providerCommandsEntry.commands, ...[...reservedCommandNames].map((name) => ({ name }))],
      skills,
      activeProvider: provider,
      onInvoke: () => {},
    }),
    [skills, providerCommandsEntry.commands, reservedCommandNames, provider],
  );

  const providerCommandItems = useMemo(
    () =>
      buildProviderCommands({
        provider,
        commands: providerCommandsEntry.commands,
        reservedNames: reservedCommandNames,
      }),
    [providerCommandsEntry.commands, reservedCommandNames, provider],
  );

  const commandRegistry = useMemo(
    () => {
      const registry = buildCommandRegistry(
        skills,
        providerCommandsEntry.commands.filter(
          (command) => !reservedCommandNames.has(command.name.toLowerCase()),
        ),
      );
      for (const name of reservedCommandNames) registry.delete(name);
      return registry;
    },
    [skills, providerCommandsEntry.commands, reservedCommandNames],
  );

  const pendingCommand = useMemo(
    () => parseLeadingCommand(draft, commandRegistry),
    [draft, commandRegistry],
  );

  const highlightSegments = useMemo(
    () => segmentDraftHighlight(draft, skills, stagedAttachments, commandRegistry),
    [draft, skills, stagedAttachments, commandRegistry],
  );

  const slashLeadsMessage = useMemo(
    () =>
      slashAnchor !== null &&
      draft.slice(0, slashAnchor.start).trim().length === 0,
    [slashAnchor, draft],
  );

  const allSlashItems = useMemo(
    () => slashAnchor?.trigger === "$" ? skillItems.map((item) => ({ ...item, command: item.command.replace(/^\//, "$") })) : [
      ...modeCommands,
      workflowCommand,
      modelCommand,
      ...skillItems,
      ...(slashLeadsMessage ? MESSAGE_DELIVERY_OPTIONS.map((option): SlashCommandItem => ({
        id: `delivery:${option.value}`, label: option.label, command: `/${option.value}`,
        description: option.value === "steer" && streaming && !supportsSteering ? STEERING_UNAVAILABLE : option.description,
        disabled: option.value === "steer" && streaming && !supportsSteering,
        group: "MESSAGE DELIVERY", onSelect: () => {},
      })) : []),
      ...(slashLeadsMessage || helpOpen ? providerCommandItems : []),
      sideChatCommand,
      {
        id: "composer:help", label: "Commands and skills", command: "/help", icon: SquareSlash,
        description: "Browse available commands and controls for this provider", group: "CHAT",
        onSelect: () => setHelpOpen(true),
      },
      ...[{ name: "skills", label: "Manage skills", section: "skills", description: "View installed skills and enable or disable definitions" },
        { name: "settings", label: "Agent settings", section: "agent", description: "Open Codemux agent settings" },
        { name: "usage", label: "Usage", section: "usage", description: "View provider usage and limits" }].map((action): SlashCommandItem => ({
          id: `composer:${action.name}`, label: action.label, command: `/${action.name}`, icon: Settings,
          description: action.description, disabled: provider === "acp" && action.name !== "settings", group: "CHAT",
          onSelect: () => action.section === "usage"
            ? useUIStore.getState().setShowUsage(true)
            : useUIStore.getState().setShowSettings(true, action.section),
        })),
      ...(provider === "codex" ? [{
        id: "composer:hooks", label: "Hooks", command: "/hooks", icon: Settings,
        description: "View and manage lifecycle hooks", group: "CHAT",
        onSelect: () => setHooksOpen(true),
      }] : []),
      {
        id: "composer:permissions", label: "Permissions", command: "/permissions", icon: Settings,
        description: "Choose this provider's access mode", group: "CHAT",
        disabled: !configurationEnabled || mode !== "default" || !permissionModes?.length,
        onSelect: () => {
          if (configInMenuRef.current) {
            setAttachOpen(true);
            setAttachSubmode("main");
            setAttachQuery("");
            requestAnimationFrame(() => setPermissionPickerOpenSignal((signal) => signal + 1));
            return;
          }
          setPermissionPickerOpenSignal((signal) => signal + 1);
        },
      },
      {
        id: "composer:refresh", label: "Refresh commands and skills", command: "/refresh", icon: RotateCw,
        description: "Reload the current provider and project inventory", group: "CHAT",
        disabled: skillsLoading || providerCommandsEntry.loading,
        onSelect: () => { void loadSkills(cwd ?? null, true); void loadProviderCommands(provider, cwd ?? null, true, threadId); },
      },
      {
        id: "composer:mcp", label: "MCP servers", command: "/mcp", icon: Server,
        description: "View and manage connected tools", group: "CHAT",
        onSelect: () => { setAttachOpen(true); setAttachSubmode("mcp"); setAttachQuery(""); },
      },
    ],
    [
      slashAnchor?.trigger,
      helpOpen,
      permissionModes, configurationEnabled, mode,
      skillsLoading, providerCommandsEntry.loading, loadSkills, loadProviderCommands, cwd, provider, threadId,
      modeCommands,
      workflowCommand,
      sideChatCommand,
      modelCommand,
      skillItems,
      providerCommandItems,
      slashLeadsMessage,
      streaming,
      supportsSteering,
    ],
  );

  const slashPopupFooter = useMemo(() => {
    if (slashAnchor?.command) return null;
    if (skillsError || skillAdapterError) {
      return { tone: "error" as const, message: `Skills: ${skillsError ?? skillAdapterError}` };
    }
    if (slashLeadsMessage && providerCommandsEntry.error) {
      return {
        tone: "error" as const,
        message: `Commands: ${providerCommandsEntry.error}`,
      };
    }
    if (skillsLoading && !skillsLoaded) {
      return { tone: "muted" as const, message: "Loading skills…" };
    }
    if (
      slashLeadsMessage &&
      providerCommandsEntry.loading &&
      !providerCommandsEntry.loaded
    ) {
      return { tone: "muted" as const, message: "Loading commands…" };
    }
    return null;
  }, [
    slashAnchor?.command,
    skillsError,
    skillAdapterError,
    skillsLoading,
    skillsLoaded,
    slashLeadsMessage,
    providerCommandsEntry.error,
    providerCommandsEntry.loading,
    providerCommandsEntry.loaded,
  ]);

  const slashArgCommand = slashAnchor?.command;
  const filteredItems = useMemo(() => {
    const query = slashAnchor?.query ?? "";
    if (!slashArgCommand) return filterSlashItems(allSlashItems, query);
    const name = slashArgCommand.toLowerCase();
    const advertised = providerCommandItems.some(
      (item) => item.label.toLowerCase() === name,
    );
    return advertised
      ? buildSubcommandItems(slashArgCommand, query, { hasActiveGoal })
      : [];
  }, [
    allSlashItems,
    providerCommandItems,
    slashArgCommand,
    slashAnchor?.query,
    hasActiveGoal,
  ]);

  const caretAtEnd =
    caret !== null && caret.value === draft ? caret.atEnd : true;
  const argumentGhost = useMemo(
    () =>
      slashArgumentPlaceholder({
        value: draft,
        caretAtEnd,
        commands: providerCommandItems,
        context: { hasActiveGoal },
      }),
    [draft, caretAtEnd, providerCommandItems, hasActiveGoal],
  );

  const showHighlights = argumentGhost !== null || highlightSegments.some((seg) => seg.kind !== "plain");
  useLayoutEffect(() => {
    if (showHighlights) handleTextareaScroll();
  }, [showHighlights, handleTextareaScroll]);

  useEffect(() => {
    if (!slashAnchor) return;
    const current = slashHighlight.get();
    if (current && filteredItems.some((i) => i.id === current)) return;
    slashHighlight.set(filteredItems[0]?.id ?? null);
  }, [slashAnchor, filteredItems, slashHasHighlight, slashHighlight]);

  const slashOpen =
    slashAnchor !== null &&
    (!slashAnchor.command || filteredItems.length > 0);

  const draftLeadsWithSlash = useMemo(() => /^\s*[/$]/.test(draft), [draft]);
  const commandsWanted = slashOpen || draftLeadsWithSlash;

  useEffect(() => {
    if (!commandsWanted && !helpOpen) return;
    void loadSkills(cwd ?? null);
  }, [commandsWanted, helpOpen, cwd, loadSkills, skillsGeneration]);

  useEffect(() => {
    if (!slashOpen) return;
    void startSkillsWatcher(cwd ?? null, includePluginSkills).catch(
      (error) => console.warn("[skills] watcher failed to start:", error),
    );
  }, [slashOpen, cwd, includePluginSkills]);

  useEffect(() => {
    if (!commandsWanted && !helpOpen) return;
    void loadProviderCommands(
      provider,
      cwd ?? null,
      catalogueFollowsSession(provider),
      threadId,
    );
    if (!catalogueFollowsSession(provider) || (!slashOpen && !helpOpen)) return;
    const timer = window.setInterval(() => void loadProviderCommands(provider, cwd ?? null, true, threadId), 2000);
    return () => window.clearInterval(timer);
  }, [commandsWanted, helpOpen, slashOpen, cwd, loadProviderCommands, provider, threadId]);

  useEffect(() => {
    if (!mentionOpen) return;
    if (parsedMention.category !== "file") return;
    if (!cwd) {
      setFileMatches(EMPTY_FILE_MATCHES);
      return;
    }
    let cancelled = false;
    const trimmed = parsedMention.filter.trim();
    const timer = setTimeout(async () => {
      try {
        const matches = await listProjectFiles(
          cwd,
          trimmed.length > 0 ? trimmed : null,
          MENTION_FETCH_LIMIT,
        );
        if (!cancelled) setFileMatches(matches);
      } catch {
        if (!cancelled) setFileMatches(EMPTY_FILE_MATCHES);
      }
    }, MENTION_FETCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mentionOpen, parsedMention.category, parsedMention.filter, cwd]);

  useEffect(() => {
    if (!mentionOpen) return;
    if (parsedMention.category !== "issue") return;
    if (!cwd || repoSupported === false) {
      setMentionIssueMatches(EMPTY_ISSUE_MATCHES);
      return;
    }
    if (providerCliInstalled === false || providerAuthenticated === false) {
      setMentionIssueMatches(EMPTY_ISSUE_MATCHES);
      return;
    }
    let cancelled = false;
    const filter = parsedMention.filter.trim();
    const timer = setTimeout(async () => {
      try {
        if (/^\d+$/.test(filter)) {
          const num = Number.parseInt(filter, 10);
          const issue = await getGithubIssueByPath(cwd, num);
          if (!cancelled) setMentionIssueMatches([issue]);
          return;
        }
        const matches = await listGithubIssuesByPath(
          cwd,
          filter.length > 0 ? filter : undefined,
        );
        if (!cancelled) setMentionIssueMatches(matches);
      } catch {
        if (!cancelled) setMentionIssueMatches(EMPTY_ISSUE_MATCHES);
      }
    }, MENTION_FETCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    mentionOpen,
    parsedMention.category,
    parsedMention.filter,
    cwd,
    repoSupported,
    providerCliInstalled,
    providerAuthenticated,
  ]);

  useEffect(() => {
    if (!mentionOpen) return;
    if (parsedMention.category !== "pr") return;
    if (!cwd || repoSupported === false) {
      setMentionPrMatches(EMPTY_PR_MATCHES);
      return;
    }
    if (providerCliInstalled === false || providerAuthenticated === false) {
      setMentionPrMatches(EMPTY_PR_MATCHES);
      return;
    }
    let cancelled = false;
    const filter = parsedMention.filter.trim();
    const timer = setTimeout(async () => {
      try {
        if (/^\d+$/.test(filter)) {
          const num = Number.parseInt(filter, 10);
          const pr = await getGithubPrByPath(cwd, num);
          if (!cancelled) setMentionPrMatches([pr]);
          return;
        }
        const list = await listPullRequests(cwd, "open");
        const filtered =
          filter.length === 0
            ? list
            : list.filter(
                (p) =>
                  p.title.toLowerCase().includes(filter.toLowerCase()) ||
                  String(p.number).includes(filter),
              );
        if (!cancelled) setMentionPrMatches(filtered);
      } catch {
        if (!cancelled) setMentionPrMatches(EMPTY_PR_MATCHES);
      }
    }, MENTION_FETCH_DEBOUNCE_MS);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [
    mentionOpen,
    parsedMention.category,
    parsedMention.filter,
    cwd,
    repoSupported,
    providerCliInstalled,
    providerAuthenticated,
  ]);

  useEffect(() => {
    if (!mentionOpen) return;
    if (
      parsedMention.category !== "session" &&
      parsedMention.category !== "file"
    ) {
      return;
    }
    if (!workspaceId) {
      setMentionSessionMatches(EMPTY_SESSION_MATCHES);
      setMentionSessionsLoading(false);
      setMentionSessionsError(null);
      return;
    }
    let cancelled = false;
    setMentionSessionsLoading(true);
    setMentionSessionsError(null);
    void agentChatListSessionMentions(workspaceId, cwd, threadId, 30)
      .then((sessions) => {
        if (!cancelled) setMentionSessionMatches(sessions);
      })
      .catch((error) => {
        if (cancelled) return;
        setMentionSessionMatches(EMPTY_SESSION_MATCHES);
        setMentionSessionsError(String(error));
      })
      .finally(() => {
        if (!cancelled) setMentionSessionsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [mentionOpen, parsedMention.category, workspaceId, cwd, threadId]);

  const closeSlash = () => {
    setSlashAnchor(null);
    slashHighlight.set(null);
  };

  const closeMention = useCallback(() => {
    setMentionAnchor(null);
    mentionHighlight.set(null);
    mentionHighlightPinnedRef.current = false;
    setFileMatches(EMPTY_FILE_MATCHES);
    setMentionIssueMatches(EMPTY_ISSUE_MATCHES);
    setMentionPrMatches(EMPTY_PR_MATCHES);
    setMentionSessionMatches(EMPTY_SESSION_MATCHES);
    setMentionSessionsLoading(false);
    setMentionSessionsError(null);
  }, []);

  const closeAttachPopup = useCallback(() => {
    setAttachOpen(false);
    setAttachSubmode("main");
    setAttachQuery("");
  }, []);

  useEffect(() => {
    // On mobile Radix owns dismissal, including taps on the sheet header.
    if ((!attachOpen || mobileLayout) && !slashAnchor && !mentionAnchor) return;
    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (!target) return;
      if (
        target.closest("[data-radix-popper-content-wrapper]") ||
        target.closest('[data-testid="slash-command-popup"]') ||
        target.closest('[data-testid="composer-command-menu"]') ||
        target.closest('[data-testid="composer-issue-picker"]') ||
        target.closest('[data-testid="composer-pr-picker"]') ||
        target.closest('[data-testid="composer-attach-button"]')
      ) {
        return;
      }
      if (attachOpen) closeAttachPopup();
      if (slashAnchor) {
        setSlashAnchor(null);
        slashHighlight.set(null);
      }
      if (mentionAnchor) closeMention();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown, true);
    };
  }, [
    attachOpen,
    mobileLayout,
    slashAnchor,
    mentionAnchor,
    closeAttachPopup,
    closeMention,
  ]);

  const insertAtCursor = useCallback(
    (insertion: string) => {
      const ta = textareaRef.current;
      const cursor = ta?.selectionStart ?? draft.length;
      const before = draft.slice(0, cursor);
      const after = draft.slice(cursor);
      const next = before + insertion + after;
      onDraftChange(next);
      const newCursor = (before + insertion).length;
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(newCursor, newCursor);
      });
    },
    [draft, onDraftChange],
  );

  const insertInlineToken = useCallback(
    (basename: string) => {
      const ta = textareaRef.current;
      const cursor = ta?.selectionStart ?? draft.length;
      const after = draft.slice(cursor);
      const insertion = `@${basename}${after.startsWith(" ") ? "" : " "}`;
      insertAtCursor(insertion);
    },
    [draft, insertAtCursor],
  );

  const handleAttachClick = useCallback(() => {
    if (attachOpen) {
      closeAttachPopup();
      return;
    }
    setAttachOpen(true);
    setAttachSubmode("main");
    setAttachQuery("");
    if (slashAnchor) {
      setSlashAnchor(null);
      slashHighlight.set(null);
    }
    if (mentionAnchor) closeMention();
  }, [
    attachOpen,
    closeAttachPopup,
    slashAnchor,
    mentionAnchor,
    closeMention,
  ]);

  useEffect(() => {
    if (!attachOpen) return;
    if (attachSubmode !== "mcp") return;
    let cancelled = false;
    void listMcpServers(cwd ?? null)
      .then((servers) => {
        if (!cancelled) setAttachMcpServers(servers);
      })
      .catch((err) => {
        console.warn("[mcp] listMcpServers (+ popup) failed:", err);
      });
    return () => {
      cancelled = true;
    };
  }, [attachOpen, attachSubmode, cwd]);

  useEffect(() => {
    if (!attachOpen || attachSubmode !== "session") return;
    if (!workspaceId) {
      setAttachSessionMatches(EMPTY_SESSION_MATCHES);
      return;
    }
    let cancelled = false;
    setAttachSessionsLoading(true);
    void agentChatListSessionMentions(workspaceId, cwd, threadId, 30)
      .then((sessions) => {
        if (!cancelled) setAttachSessionMatches(sessions);
      })
      .catch(() => {
        if (!cancelled) setAttachSessionMatches(EMPTY_SESSION_MATCHES);
      })
      .finally(() => {
        if (!cancelled) setAttachSessionsLoading(false);
      });
    return () => {
      cancelled = true;
    };
  }, [attachOpen, attachSubmode, workspaceId, cwd, threadId]);

  useEffect(() => {
    if (!attachOpen) return;
    if (attachSubmode !== "file" && attachSubmode !== "folder") return;
    if (!cwd) {
      if (attachSubmode === "file") setAttachFileMatches(EMPTY_FILE_MATCHES);
      else setAttachFolderMatches(EMPTY_FOLDER_MATCHES);
      return;
    }
    let cancelled = false;
    if (attachSubmode === "file") {
      void listProjectFiles(cwd, null, ATTACH_BROWSE_LIMIT)
        .then((matches) => {
          if (!cancelled) setAttachFileMatches(matches);
        })
        .catch(() => {
          if (!cancelled) setAttachFileMatches(EMPTY_FILE_MATCHES);
        });
    } else {
      void listProjectFolders(cwd, null, ATTACH_BROWSE_LIMIT)
        .then((matches) => {
          if (!cancelled) setAttachFolderMatches(matches);
        })
        .catch(() => {
          if (!cancelled) setAttachFolderMatches(EMPTY_FOLDER_MATCHES);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [attachOpen, attachSubmode, cwd]);

  const buildSessionRows = useCallback(
    (
      sessions: AgentChatSessionMention[],
      rawFilter: string,
      options: { group?: string; limit?: number; idPrefix?: string } = {},
    ): SlashCommandItem[] => {
      const { group, limit, idPrefix = "session" } = options;
      const filter = rawFilter.trim().toLowerCase();
      const alreadyAttached = new Set(
        stagedAttachments
          .filter((attachment) => attachment.kind === "session")
          .map((attachment) => attachment.ref),
      );
      const matched = sessions
        .filter((session) => !alreadyAttached.has(session.thread_id))
        .filter((session) => {
          if (!filter) return true;
          return [
            sessionMentionTitle(session),
            session.preview,
            session.provider,
            session.cwd ?? "",
          ].some((value) => value.toLowerCase().includes(filter));
        });
      return (typeof limit === "number" ? matched.slice(0, limit) : matched).map(
        (session) => {
          const timestamp = parseSqliteTimestamp(session.last_active_at);
          const when = Number.isFinite(timestamp)
            ? relativeTime(new Date(timestamp))
            : "Earlier";
          return {
            id: `${idPrefix}:${session.thread_id}`,
            label: sessionMentionTitle(session),
            description:
              compactSessionPreview(session.preview) ||
              `${session.message_count} visible messages`,
            command: `@session:${sessionMentionToken(session)}`,
            icon: MessagesSquare,
            group:
              group ??
              (cwd && session.cwd === cwd ? "CURRENT CHECKOUT" : "WORKSPACE"),
            stacked: true,
            rightAdornment: (
              <span className="flex h-full min-w-20 flex-col items-end justify-center leading-none">
                <span className="text-caption font-medium text-muted-foreground">
                  {sessionProviderLabel(session.provider)}
                </span>
                <span className="mt-1 whitespace-nowrap text-caption tabular-nums text-subtle-foreground">
                  {when}
                </span>
              </span>
            ),
            onSelect: () => {},
          };
        },
      );
    },
    [stagedAttachments, cwd],
  );

  const mentionItems = useMemo<SlashCommandItem[]>(() => {
    if (parsedMention.category === "session") {
      return buildSessionRows(mentionSessionMatches, parsedMention.filter);
    }
    if (parsedMention.category === "issue") {
      return mentionIssueMatches.map((issue) => {
        const isOpen = issue.state.toUpperCase() !== "CLOSED";
        return {
          id: `issue:${issue.number}`,
          label: `#${issue.number}`,
          description: issue.title,
          command: isOpen ? "open" : "closed",
          icon: isOpen ? CircleDot : CircleCheck,
          iconClassName: isOpen ? "text-ok" : "text-muted-foreground",
          group: "ISSUES",
          onSelect: () => {},
        };
      });
    }
    if (parsedMention.category === "pr") {
      return mentionPrMatches.map((pr) => {
        const upper = pr.state.toUpperCase();
        let Icon = GitPullRequest;
        let iconClassName = "text-ok";
        let badge = "open";
        if (upper === "MERGED") {
          Icon = GitMerge;
          iconClassName = "text-chart-4";
          badge = "merged";
        } else if (upper === "CLOSED") {
          Icon = GitPullRequestClosed;
          iconClassName = "text-bad";
          badge = "closed";
        } else if (pr.is_draft) {
          Icon = GitPullRequestDraft;
          iconClassName = "text-muted-foreground";
          badge = "draft";
        }
        return {
          id: `pr:${pr.number}`,
          label: `#${pr.number}`,
          description: pr.title,
          command: badge,
          icon: Icon,
          iconClassName,
          group: "PULL REQUESTS",
          onSelect: () => {},
        };
      });
    }
    return [
      ...buildSessionRows(mentionSessionMatches, parsedMention.filter, {
        group: "CHATS",
        limit: BARE_MENTION_SESSION_ROWS,
      }),
      ...fileMatches.map((match) => ({
        id: `file:${match.absolute_path}`,
        label: match.path,
        command: `@${basename(match.path)}`,
        icon: FileIcon,
        group: "FILES",
        onSelect: () => {},
      })),
    ];
  }, [
    parsedMention.category,
    parsedMention.filter,
    mentionIssueMatches,
    mentionPrMatches,
    mentionSessionMatches,
    fileMatches,
    buildSessionRows,
  ]);

  const hostingBlockedHint = useMemo<string | null>(() => {
    if (repoSupported === false) return `Not a ${scProvider.name} repo`;
    if (providerCliInstalled === false && scProvider.cli) {
      return `Install ${scProvider.cli} from ${scProvider.installUrl}`;
    }
    if (providerAuthenticated === false) return `Run ${scProvider.loginCommand}`;
    return null;
  }, [repoSupported, providerCliInstalled, providerAuthenticated, scProvider]);

  const hostingAttachDisabled =
    repoSupported !== true ||
    providerCliInstalled === false ||
    providerAuthenticated === false;

  const mentionPopupFooter = useMemo(() => {
    if (parsedMention.category === "session") {
      if (!workspaceId) {
        return {
          tone: "muted" as const,
          message: "Choose an existing workspace before attaching a conversation.",
        };
      }
      const attachedCount = stagedAttachments.filter(
        (attachment) => attachment.kind === "session",
      ).length;
      if (attachedCount >= SESSION_ATTACHMENT_LIMIT) {
        return {
          tone: "muted" as const,
          message: `Conversation handoff limit reached (${SESSION_ATTACHMENT_LIMIT}).`,
        };
      }
      if (mentionSessionsLoading) {
        return {
          tone: "muted" as const,
          message: "Finding conversations in this workspace…",
        };
      }
      if (mentionSessionsError) {
        return {
          tone: "error" as const,
          message: "Could not load conversation history.",
        };
      }
      if (mentionItems.length === 0) {
        return {
          tone: "muted" as const,
          message: parsedMention.filter
            ? "No conversations match this search."
            : "No other conversations in this workspace yet.",
        };
      }
      return {
        tone: "muted" as const,
        message: `Shares visible chat prose with ${sessionProviderLabel(provider)} · tools and hidden reasoning stay private.`,
      };
    }
    if (
      parsedMention.category === "issue" ||
      parsedMention.category === "pr"
    ) {
      const noun =
        parsedMention.category === "issue"
          ? "issues"
          : `${scProvider.shortNoun}s`;
      if (!cwd) {
        return {
          tone: "muted" as const,
          message: `Open this chat in a project to attach ${noun}.`,
        };
      }
      if (repoSupported === false) {
        return {
          tone: "muted" as const,
          message: `Not a ${scProvider.name} repo.`,
        };
      }
      if (providerCliInstalled === false && scProvider.cli) {
        return {
          tone: "muted" as const,
          message: `Install ${scProvider.cli} from ${scProvider.installUrl}`,
        };
      }
      if (providerAuthenticated === false) {
        return {
          tone: "muted" as const,
          message: `Sign in with: ${scProvider.loginCommand}`,
        };
      }
      return null;
    }
    if (!cwd) {
      return {
        tone: "muted" as const,
        message: "Open this chat in a project to attach files.",
      };
    }
    if (mentionItems.some((item) => item.id.startsWith("session:"))) {
      return {
        tone: "muted" as const,
        message: "Type @session: to browse every chat in this workspace.",
      };
    }
    return null;
  }, [
    parsedMention.category,
    parsedMention.filter,
    mentionItems,
    workspaceId,
    stagedAttachments,
    mentionSessionsLoading,
    mentionSessionsError,
    provider,
    cwd,
    repoSupported,
    providerCliInstalled,
    providerAuthenticated,
    scProvider,
  ]);

  const attachPopupItems = useMemo<SlashCommandItem[]>(() => {
    if (attachSubmode === "main") {
      const mainRows: SlashCommandItem[] = [
        // MODES — design tones (sky / amber / violet) on the icon
        // chips; the lucide icons stay in sync with MODE_CONFIG /
        // ModeTab so the picked mode's tab shows the same glyph.
        {
          id: "mode:plan",
          label: "Plan",
          description:
            provider === "grok"
              ? "Grok does not expose a client-controlled Plan mode"
              : "Plan and design before coding",
          command: "/plan",
          icon: ListTodo,
          group: "MODES",
          disabled:
            !configurationEnabled ||
            mode === "plan" ||
            !isChatModeSupported(provider, "plan"),
          onSelect: () => {},
        },
        {
          id: "mode:debug",
          label: "Debug",
          description: DEBUG_MODE_DESCRIPTION,
          command: "/debug",
          icon: Bug,
          group: "MODES",
          disabled: !configurationEnabled || mode === "debug" || !isChatModeSupported(provider, "debug"),
          onSelect: () => {},
        },
        {
          id: "mode:ask",
          label: "Ask",
          description: askModeDescription(provider, sessionProviderLabel(provider)),
          command: "/ask",
          icon: MessageCircleQuestion,
          group: "MODES",
          disabled:
            !configurationEnabled ||
            mode === "ask" ||
            !isChatModeSupported(provider, "ask"),
          onSelect: () => {},
        },
        workflowCommand,
        ...(workspaceId && workflowsAvailable
          ? [
              {
                id: "workflows:panel",
                label: "Workflows panel",
                description: "Set up and follow workflow runs",
                command: "",
                icon: Network,
                group: "WORKFLOWS",
                onSelect: () =>
                  useUIStore.getState().setRightPanelTab(workspaceId, "workflows"),
              },
            ]
          : []),
        sideChatCommand,
        {
          id: "attach:file",
          label: "File…",
          description: "Pick a file from your project",
          command: "",
          icon: FileIcon,
          group: "ATTACH",
          onSelect: () => {},
        },
        {
          id: "attach:folder",
          label: "Folder…",
          description: "Attach a directory tree",
          command: "",
          icon: FolderOpen,
          group: "ATTACH",
          onSelect: () => {},
        },
        {
          id: "attach:image",
          label: "Image…",
          description: modelSupportsImages
            ? "Pick an image from disk"
            : "Current model doesn't support images",
          command: "",
          icon: ImageIcon,
          group: "ATTACH",
          disabled: !modelSupportsImages,
          onSelect: () => {},
        },
        {
          id: "attach:session",
          label: "Chat…",
          description: workspaceId
            ? "Hand off another conversation's context"
            : "Open a workspace to attach a conversation",
          command: "",
          icon: MessagesSquare,
          group: "ATTACH",
          disabled: !workspaceId,
          onSelect: () => {},
        },
        {
          id: "attach:issue",
          label: `${scProvider.name} Issue…`,
          description: hostingBlockedHint ?? "Pick an issue from this repo",
          command: "",
          icon: CircleDot,
          group: "ATTACH",
          disabled: hostingAttachDisabled,
          onSelect: () => {},
        },
        {
          id: "attach:pr",
          label: `${scProvider.name} ${scProvider.shortNoun}…`,
          description:
            hostingBlockedHint ?? `Pick a ${scProvider.noun} from this repo`,
          command: "",
          icon: GitPullRequest,
          group: "ATTACH",
          disabled: hostingAttachDisabled,
          onSelect: () => {},
        },
        {
          id: "attach:mcp",
          label: "MCP servers…",
          description: "Toggle integrations the agent can call",
          command: "",
          icon: Server,
          group: "INTEGRATIONS",
          onSelect: () => {},
        },
        ...(onDelegateTask ? [{
          id: "delegate:host",
          label: "Run on host…",
          description: "Delegate a task to another machine",
          command: "",
          icon: Server,
          group: "INTEGRATIONS",
          disabled: readOnly || !sessionReady || remoteDisconnected,
          onSelect: () => {},
        }] : []),
        ...pluginActions,
      ];
      return sessionReady
        ? mainRows
        : mainRows.map((row) =>
            row.id === "workflows:panel" ? row : { ...row, disabled: true },
          );
    }
    if (attachSubmode === "mcp") {
      const rows: SlashCommandItem[] = attachMcpServers.map((server) => {
        const runtime = mcpRuntimes.get(server.id);
        const isCodemuxSelf = server.id === MCP_CODEMUX_SELF_ID;
        const isOff = mcpDisabledIds.includes(server.id);
        return {
          id: `mcp:${server.id}`,
          label: server.name,
          description: isCodemuxSelf
            ? "always on · built-in"
            : formatMcpRowStatus(runtime, isOff),
          command: "",
          icon: Server,
          group: "MCP SERVERS",
          onSelect: () => {},
          rightAdornmentInteractive: true,
          rightAdornment: isCodemuxSelf ? null : (
            <Switch
              checked={!isOff}
              onCheckedChange={() => mcpToggleDisabled(server.id)}
              aria-label={`Enable ${server.name}`}
              data-testid={`attach-mcp-${server.id}-toggle`}
            />
          ),
        };
      });
      rows.push({
        id: "mcp:settings",
        label: "Open MCP Settings",
        description: "View tools and manage servers",
        command: "",
        icon: Settings,
        group: "MCP SERVERS",
        onSelect: () => {},
      });
      return rows;
    }
    if (attachSubmode === "session") {
      return buildSessionRows(attachSessionMatches, "", {
        group: "CHATS",
        idPrefix: "attach-session",
      });
    }
    if (attachSubmode === "file") {
      return attachFileMatches.map((match) => ({
        id: `attach-file:${match.absolute_path}`,
        label: match.path,
        command: "",
        icon: FileIcon,
        group: "FILES",
        onSelect: () => {},
      }));
    }
    return attachFolderMatches.map((match) => ({
      id: `attach-folder:${match.absolute_path}`,
      label: match.path,
      description: `${match.item_count} item${match.item_count === 1 ? "" : "s"}`,
      command: "",
      icon: FolderOpen,
      group: "FOLDERS",
      onSelect: () => {},
    }));
  }, [
    attachSubmode,
    pluginActions,
    attachFileMatches,
    attachFolderMatches,
    attachSessionMatches,
    buildSessionRows,
    workspaceId,
    attachMcpServers,
    mcpRuntimes,
    mcpDisabledIds,
    mcpToggleDisabled,
    mode,
    provider,
    hostingBlockedHint,
    hostingAttachDisabled,
    scProvider,
    modelSupportsImages,
    workflowCommand,
    workflowsAvailable,
    sideChatCommand,
    configurationEnabled,
    onDelegateTask,
    readOnly,
    sessionReady,
    remoteDisconnected,
  ]);

  const attachPopupFooter = useMemo(() => {
    if (attachSubmode === "main") return null;
    const hint = mobileLayout ? "" : " (Esc to go back)";
    if (attachSubmode === "session") {
      if (attachSessionsLoading && attachSessionMatches.length === 0) {
        return {
          tone: "muted" as const,
          message: "Finding conversations in this workspace…" + hint,
        };
      }
      if (attachSessionMatches.length === 0) {
        return {
          tone: "muted" as const,
          message: "No other conversations in this workspace yet.",
        };
      }
      return {
        tone: "muted" as const,
        message: `Shares visible chat prose with ${sessionProviderLabel(provider)} · tools and hidden reasoning stay private.`,
      };
    }
    if (!cwd) {
      return {
        tone: "muted" as const,
        message: "Open this chat in a project to browse.",
      };
    }
    if (attachSubmode === "file" && attachFileMatches.length === 0) {
      return {
        tone: "muted" as const,
        message: "Loading files…" + hint,
      };
    }
    if (attachSubmode === "folder" && attachFolderMatches.length === 0) {
      return {
        tone: "muted" as const,
        message: "Loading folders…" + hint,
      };
    }
    if (mobileLayout) return null;
    return {
      tone: "muted" as const,
      message: "Esc to go back",
    };
  }, [
    attachSubmode,
    mobileLayout,
    cwd,
    attachFileMatches.length,
    attachFolderMatches.length,
    attachSessionMatches.length,
    attachSessionsLoading,
    provider,
  ]);

  const visibleAttachItems = useMemo(
    () => filterCommandMenuItems(attachPopupItems, attachQuery),
    [attachPopupItems, attachQuery],
  );

  const handleAttachEscape = useCallback(() => {
    if (attachSubmode !== "main") {
      setAttachSubmode("main");
      setAttachQuery("");
      return;
    }
    closeAttachPopup();
    if (!isTouchScreen()) requestAnimationFrame(() => textareaRef.current?.focus());
  }, [attachSubmode, closeAttachPopup]);

  const handleAttachPopupSelect = useCallback(
    (item: SlashCommandItem) => {
      if (item.disabled) return;
      if (item.id.startsWith("plugin:") || item.id === "workflows:panel") { item.onSelect(); closeAttachPopup(); return; }
      if (item.id === "delegate:host") {
        if (readOnly || !sessionReady || remoteDisconnected) return;
        closeAttachPopup();
        onDelegateTask?.();
        return;
      }
      if (item.id === "attach:file") {
        setAttachSubmode("file");
        setAttachQuery("");
        return;
      }
      if (item.id === "attach:folder") {
        setAttachSubmode("folder");
        setAttachQuery("");
        return;
      }
      if (item.id === "attach:issue") {
        setAttachSubmode("issue");
        setAttachQuery("");
        return;
      }
      if (item.id === "attach:pr") {
        setAttachSubmode("pr");
        setAttachQuery("");
        return;
      }
      if (item.id === "attach:session") {
        setAttachSubmode("session");
        setAttachQuery("");
        return;
      }
      if (item.id === "attach:mcp") {
        setAttachSubmode("mcp");
        setAttachQuery("");
        return;
      }
      if (item.id === "mcp:settings") {
        try {
          window.location.hash = "#settings/mcp";
        } catch {}
        window.dispatchEvent(
          new CustomEvent("codemux:open-settings", {
            detail: { section: "mcp" },
          }),
        );
        setAttachOpen(false);
        return;
      }
      if (item.id === "attach:image") {
        closeAttachPopup();
        // iOS requires the file picker to open during the initiating tap.
        if (isTouchScreen()) imageInputRef.current?.click();
        else requestAnimationFrame(() => imageInputRef.current?.click());
        return;
      }
      if (
        item.id === "mode:plan" ||
        item.id === "mode:debug" ||
        item.id === "mode:ask"
      ) {
        const nextMode = item.id.slice("mode:".length) as ActivePillMode;
        closeAttachPopup();
        onModeActivate(nextMode);
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      if (item.id === "workflow") {
        insertAtCursor("/workflow ");
        closeAttachPopup();
        return;
      }
      if (item.id === "btw") {
        if (!item.disabled) onDraftChange(withBtwPrefix(draft));
        closeAttachPopup();
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      if (item.id.startsWith("attach-file:")) {
        const match = attachFileMatches.find(
          (m) => `attach-file:${m.absolute_path}` === item.id,
        );
        if (match) {
          const filename = basename(match.path);
          insertInlineToken(filename);
          onAttachFile?.(match);
        }
        closeAttachPopup();
        return;
      }
      if (item.id.startsWith("attach-folder:")) {
        const match = attachFolderMatches.find(
          (m) => `attach-folder:${m.absolute_path}` === item.id,
        );
        if (match) {
          const folderName = basename(match.path);
          insertInlineToken(folderName);
          onAttachFolder?.(match);
        }
        closeAttachPopup();
        return;
      }
      if (item.id.startsWith("attach-session:")) {
        const sourceThreadId = item.id.slice("attach-session:".length);
        const session = attachSessionMatches.find(
          (candidate) => candidate.thread_id === sourceThreadId,
        );
        if (session) {
          insertInlineToken(`session:${sessionMentionToken(session)}`);
          onAttachSession?.(session);
        }
        closeAttachPopup();
        return;
      }
    },
    [
      attachFileMatches,
      attachFolderMatches,
      attachSessionMatches,
      insertInlineToken,
      insertAtCursor,
      closeAttachPopup,
      onAttachFile,
      onAttachFolder,
      onAttachSession,
      onDelegateTask,
      readOnly,
      sessionReady,
      remoteDisconnected,
      onModeActivate,
    ],
  );

  const mentionAutoPicksChats = parsedMention.category === "session";
  useEffect(() => {
    if (!mentionOpen) return;
    const mentionHighlighted = mentionHighlight.get();
    const ids = mentionItems.map((item) => item.id);
    const autoPick = mentionAutoPicksChats
      ? (ids[0] ?? null)
      : (ids.find((id) => !id.startsWith("session:")) ?? null);
    if (mentionHighlighted && ids.includes(mentionHighlighted)) {
      const strandedOnChat =
        !mentionHighlightPinnedRef.current &&
        !mentionAutoPicksChats &&
        mentionHighlighted.startsWith("session:") &&
        autoPick !== mentionHighlighted;
      if (!strandedOnChat) return;
    }
    mentionHighlight.set(autoPick);
  }, [mentionOpen, mentionItems, mentionChatHighlight, mentionAutoPicksChats, mentionHighlight]);

  const replaceMentionWithToken = useCallback(
    (token: string) => {
      if (!mentionAnchor) {
        requestAnimationFrame(() => textareaRef.current?.focus());
        return;
      }
      const consumed = 1 + mentionAnchor.query.length;
      const before = draft.slice(0, mentionAnchor.start);
      const after = draft.slice(mentionAnchor.start + consumed);
      const insertion = `@${token}${after.startsWith(" ") ? "" : " "}`;
      const next = before + insertion + after;
      onDraftChange(next);
      const cursor = (before + insertion).length;
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (!el) return;
        el.focus();
        el.setSelectionRange(cursor, cursor);
      });
    },
    [mentionAnchor, draft, onDraftChange],
  );

  const handleMentionPopupSelect = useCallback(
    (item: SlashCommandItem) => {
      if (item.id.startsWith("session:")) {
        const sourceThreadId = item.id.slice("session:".length);
        const session = mentionSessionMatches.find(
          (candidate) => candidate.thread_id === sourceThreadId,
        );
        if (!session) {
          closeMention();
          return;
        }
        replaceMentionWithToken(`session:${sessionMentionToken(session)}`);
        closeMention();
        onAttachSession?.(session);
        return;
      }
      if (item.id.startsWith("issue:")) {
        const num = Number.parseInt(item.id.slice("issue:".length), 10);
        const issue = mentionIssueMatches.find((i) => i.number === num);
        if (!issue) {
          closeMention();
          return;
        }
        replaceMentionWithToken(`#${issue.number}`);
        closeMention();
        onAttachIssue?.(issue);
        return;
      }
      if (item.id.startsWith("pr:")) {
        const num = Number.parseInt(item.id.slice("pr:".length), 10);
        const pr = mentionPrMatches.find((p) => p.number === num);
        if (!pr) {
          closeMention();
          return;
        }
        replaceMentionWithToken(`!${pr.number}`);
        closeMention();
        onAttachPr?.(pr);
        return;
      }
      const match = fileMatches.find(
        (m) => `file:${m.absolute_path}` === item.id,
      );
      if (!match) {
        closeMention();
        return;
      }
      const filename = basename(match.path);
      replaceMentionWithToken(filename);
      closeMention();
      onAttachFile?.(match);
    },
    [
      fileMatches,
      mentionIssueMatches,
      mentionPrMatches,
      mentionSessionMatches,
      replaceMentionWithToken,
      onAttachFile,
      onAttachIssue,
      onAttachPr,
      onAttachSession,
      closeMention,
    ],
  );

  const handleSlashSelect = (item: SlashCommandItem) => {
    if (item.disabled) return;
    if (slashAnchor) {
      const consumedLength = slashAnchor.command
        ? 1 + slashAnchor.command.length + 1 + slashAnchor.query.length
        : 1 + slashAnchor.query.length;
      const before = draft.slice(0, slashAnchor.start);
      const after = draft.slice(slashAnchor.start + consumedLength);

      if (
        item.id.startsWith("skill:") ||
        item.id.startsWith("provider-command:") ||
        item.id.startsWith("subcommand:") ||
        item.id.startsWith("delivery:") ||
        item.id === "workflow" ||
        item.id === "btw"
      ) {
        const tokenName = item.command.replace(/^[/$]/, "");
        const insertion = `${slashAnchor.trigger === "$" || item.command.startsWith("$") ? "$" : "/"}${tokenName}${after.startsWith(" ") ? "" : " "}`;
        const next = before + insertion + after;
        onDraftChange(next);
        const newCursor = (before + insertion).length;
        requestAnimationFrame(() => {
          const el = textareaRef.current;
          if (!el) return;
          el.focus();
          el.setSelectionRange(newCursor, newCursor);
        });
        const argHit = item.id.startsWith("provider-command:")
          ? findSlashArgAtCursor(next, newCursor)
          : null;
        if (argHit) {
          setSlashAnchor(argHit);
          slashHighlight.set(null);
          item.onSelect();
          return;
        }
      } else {
        onDraftChange(before + after);
        // `/model` hands focus to the footer's model-picker popover —
        // refocusing the textarea here would immediately dismiss it
        // (Radix closes on focus-outside). Every other state-only pick
        // returns focus to the textarea so the user keeps typing.
        if (!item.id.startsWith("composer:")) {
          requestAnimationFrame(() => textareaRef.current?.focus());
        }
      }
    } else {
      requestAnimationFrame(() => textareaRef.current?.focus());
    }
    closeSlash();
    item.onSelect();
  };

  const handlePasteImage = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      if (!onAttachImage) return;

      // The clipboard is only readable during dispatch. Snapshot all the
      // files before the first await. Browsers can expose either list or both.
      const images = Array.from(e.clipboardData?.files ?? []).filter((file) =>
        file.type.startsWith("image/"),
      );
      if (!images.length) {
        for (const item of Array.from(e.clipboardData?.items ?? [])) {
          if (item.kind !== "file" || !item.type.startsWith("image/")) continue;
          const file = item.getAsFile();
          if (file) images.push(file);
        }
      }
      if (images.length) {
        e.preventDefault();
        for (const file of images) await onAttachImage(file);
        return;
      }
      // A paired desktop's clipboard is unrelated to a paste on this device.
      if (isRemoteClient()) return;

      let payload: Awaited<ReturnType<typeof pasteClipboardImage>>;
      try {
        payload = await pasteClipboardImage();
      } catch {
        return;
      }
      if (!payload.bytes.length) return;
      // Defensive preventDefault to match the dialog. On WebKit an
      // image-only clipboard pastes no text, so by the time this async
      // call resolves there's nothing to clobber; on a text+image
      // clipboard the text has already been pasted (acceptable — the
      // user gets both the text and the attached image).
      e.preventDefault();
      const file = new File([payload.bytes], "pasted-image.png", {
        type: payload.mime || "image/png",
      });
      await onAttachImage(file);
    },
    [onAttachImage],
  );

  const handleDragOver = useCallback((e: React.DragEvent) => {
    if (e.dataTransfer.types.includes("Files")) {
      e.preventDefault();
    }
  }, []);

  const handleDragEnter = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    setDragDepth((d) => d + 1);
  }, []);
  const handleDragLeave = useCallback((e: React.DragEvent) => {
    if (!e.dataTransfer.types.includes("Files")) return;
    setDragDepth((d) => Math.max(0, d - 1));
  }, []);

  const handleDrop = useCallback(
    async (e: React.DragEvent) => {
      setDragDepth(0);
      if (!onAttachImage) return;
      const files = Array.from(e.dataTransfer?.files ?? []);
      const imageFiles = files.filter((f) => f.type.startsWith("image/"));
      if (imageFiles.length === 0) return;
      e.preventDefault();
      for (const file of imageFiles) {
        await onAttachImage(file);
      }
    },
    [onAttachImage],
  );

  const totalImageBytes = useMemo(
    () =>
      stagedAttachments
        .filter((a) => a.kind === "image")
        .reduce((sum, a) => sum + (a.resolvedImage?.bytes.length ?? 0), 0),
    [stagedAttachments],
  );
  const showImageSizeWarning = totalImageBytes > 5 * 1024 * 1024;

  const stagedCount = stagedAttachments.length;
  const stripAttachments = stagedAttachments.filter((a) =>
    a.kind === "image" || a.kind === "pr" || a.kind === "session",
  );
  // A phone can spend several seconds fetching a photo from its library
  // before the upload even starts. Never send just the text in that gap.
  const imageUnavailable = mobileLayout && stripAttachments.some(
    (a) => a.kind === "image" && (a.metadata.isLoading || a.metadata.error),
  );
  const showCountSoftWarning =
    stagedCount >= ATTACHMENT_SOFT_LIMIT && stagedCount < ATTACHMENT_HARD_LIMIT;
  const showCountHardWarning = stagedCount >= ATTACHMENT_HARD_LIMIT;

  const [dragDepth, setDragDepth] = useState(0);
  const isDragging = dragDepth > 0;

  const wrapperRef = useRef<HTMLDivElement | null>(null);
  const footerGapRef = useRef<HTMLDivElement | null>(null);
  const [narrow, setNarrow] = useState(false);
  const [footerFit, setFooterFit] = useState<FooterFit>({
    key: "",
    level: 0,
    fitWidths: [],
  });
  const committedFitRef = useRef(footerFit);
  const fitFooter = useCallback((key?: string) => {
    const pill = wrapperRef.current?.getBoundingClientRect().width ?? 0;
    const gapEl = footerGapRef.current;
    if (!gapEl) return;
    const spill = Math.max(0, gapEl.scrollWidth - gapEl.clientWidth);
    const gap = gapEl.getBoundingClientRect().width;
    if (pill <= 0) return;
    setNarrow(isNarrowComposer(pill));
    const gapStyle = getComputedStyle(gapEl);
    const gapFloor = Math.max(
      parseFloat(gapStyle.minWidth) || 0,
      (parseFloat(gapStyle.paddingLeft) || 0) + (parseFloat(gapStyle.paddingRight) || 0),
    );
    const minGap = Math.max(footerMinGapFor(pill, gapFloor), gap + spill);
    const measured = committedFitRef.current;
    setFooterFit((prev) =>
      prev === measured ? nextFooterFit(prev, key ?? prev.key, pill, gap, minGap) : prev,
    );
  }, []);
  useEffect(() => {
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(() => fitFooter());
    if (wrapperRef.current) observer.observe(wrapperRef.current);
    if (footerGapRef.current) observer.observe(footerGapRef.current);
    return () => observer.disconnect();
  }, [fitFooter, mobileQueueEdit]);
  const footerLadder = composerFooterLadder(footerFit.level);
  configInMenuRef.current = footerLadder.configInMenu;

  const markPluginComposerFocused = pluginComposer.markFocused;
  const handleWrapperFocus = useCallback(() => {
    markPluginComposerFocused();
  }, [markPluginComposerFocused]);

  const softwareKeyboardOpen = useSoftwareKeyboardOpen();
  const submit = useCallback((background = false) => {
    if (provider === "acp" && threadId && useCustomAcp.getState().busy[threadId]) return;
    if (remoteDisconnected || (provider === "acp" && (!acp.ready || acp.busy || !customAgentsAllowed || unsupportedAcpImages))) return;
    const action = allSlashItems.find((item) => item.id.startsWith("composer:") && item.command.toLowerCase() === draft.trim().toLowerCase());
    if (action) {
      if (action.disabled) return;
      onDraftChange("");
      setSlashAnchor(null);
      slashHighlight.set(null);
      action.onSelect();
      return;
    }
    if (softwareKeyboardOpen) textareaRef.current?.blur();
    if (background && onBackgroundSubmit) onBackgroundSubmit();
    else onSubmit();
  }, [onSubmit, onBackgroundSubmit, remoteDisconnected, draft, onDraftChange, allSlashItems, provider, threadId, acp.ready, acp.busy, customAgentsAllowed, unsupportedAcpImages, softwareKeyboardOpen]);

  const busy = streaming || sending;
  const delivery = parseMessageDelivery(draft);
  const steeringUnavailable = streaming && delivery.delivery === "steer" && !supportsSteering;
  const discoveringCommands = draftLeadsWithSlash && providerCommandsEntry.loading && !providerCommandsEntry.loaded;
  const canSubmit = !remoteDisconnected && !imageUnavailable && (provider !== "acp" || (acp.ready && !acp.busy && customAgentsAllowed && !unsupportedAcpImages)) && sessionReady && !sending && !discoveringCommands && (delivery.text.length > 0 || submitWhenEmpty) && !steeringUnavailable;
  const requested = deliveryForTurn(delivery, mode);
  const reportsRunningTurns = provider !== "opencode";
  const canAutoSteer = supportsSteering && !autoQueue && reportsRunningTurns;
  const sendAction = requested === "auto" ? (canAutoSteer ? "steer" : "queue") : requested;
  const showDeliveryHint = streaming && draft.trim().length > 0;
  const deliveryHint = steeringUnavailable
    ? "Steer unavailable"
    : mobileLayout || softwareKeyboardOpen
      ? null
      : `Enter to ${sendAction}`;

  const footerKey = [
    provider,
    model,
    effort,
    contextWindow,
    serviceTier,
    permissionMode,
    busy,
    delivery.delivery,
    sendAction,
    streaming && draft.trim().length > 0,
    contextReadoutText(contextUsage, contextUsageSeedMaxTokens, mobileLayout) ?? "",
  ].join("|");
  useLayoutEffect(() => {
    committedFitRef.current = footerFit;
    fitFooter(footerKey);
  }, [fitFooter, footerKey, footerFit, mobileQueueEdit]);
  const dropTarget = paneDragActive || isDragging;
  const textareaMinPx =
    minTextareaPx ??
    (isDraft ? MIN_TEXTAREA_PX : narrow ? 0 : OPEN_TEXTAREA_PX);
  const placeholderText =
    sessionReady || sessionAwaitingIntent
      ? (placeholderOverride ?? placeholderForMode(mode, isDraft))
      : "Starting session…";
  const handleModeTabLeave = useCallback(() => {
    textareaRef.current?.focus({ preventScroll: true });
    onModeRemove();
  }, [onModeRemove]);
  const arrowNavigation = usePopupArrowNavigation(slashOpen || mentionOpen, (direction) => {
    const items = slashOpen ? filteredItems : mentionItems;
    const highlight = slashOpen ? slashHighlight : mentionHighlight;
    if (!slashOpen) mentionHighlightPinnedRef.current = true;
    highlight.set((current) => {
      const index = current ? items.findIndex((item) => item.id === current) : -1;
      const next = Math.max(0, Math.min(index + direction, items.length - 1));
      return items[next]?.id ?? null;
    });
  });

  const resolvedKeybinds = useResolvedKeybinds();
  const interruptKeys = resolvedKeybinds.getKeysForAction("interruptAgent");
  const sideQuestionKeys = resolvedKeybinds.getKeysForAction("sideQuestion");
  const steerQueuedKeys = resolvedKeybinds.getKeysForAction("steerNextQueued");
  const editQueuedKeys = resolvedKeybinds.getKeysForAction("editLastQueued");

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (composingRef.current || e.nativeEvent.isComposing) return;
    if (e.shiftKey && e.key === "Tab") {
      e.preventDefault();
      if (!configurationEnabled) return;
      let next = nextModeInCycle(mode);
      while (!isChatModeSupported(provider, next)) next = nextModeInCycle(next);
      if (next === "default") {
        onModeRemove();
      } else {
        onModeActivate(next as ActivePillMode);
      }
      return;
    }

    if (slashOpen) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeSlash();
        return;
      }
      if (filteredItems.length > 0) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          arrowNavigation.navigate({ key: e.key, repeat: e.repeat, timeStamp: e.timeStamp });
          return;
        }
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          const item = filteredItems.find((i) => i.id === slashHighlight.get());
          if (item) handleSlashSelect(item);
          return;
        }
      }
    }

    if (mentionOpen) {
      if (e.key === "Escape") {
        e.preventDefault();
        closeMention();
        return;
      }
      if (mentionItems.length > 0) {
        if (e.key === "ArrowDown" || e.key === "ArrowUp") {
          e.preventDefault();
          e.stopPropagation();
          arrowNavigation.navigate({ key: e.key, repeat: e.repeat, timeStamp: e.timeStamp });
          return;
        }
        if (e.key === "Enter" && !e.shiftKey) {
          e.preventDefault();
          const item = mentionItems.find((i) => i.id === mentionHighlight.get());
          if (item) handleMentionPopupSelect(item);
          return;
        }
      }
    }

    if (steerQueuedKeys && matchesKeyCombo(e.nativeEvent, steerQueuedKeys) && onSteerNextQueued?.()) {
      e.preventDefault();
      return;
    }
    if (editQueuedKeys && matchesKeyCombo(e.nativeEvent, editQueuedKeys) && onEditLastQueued?.()) {
      e.preventDefault();
      return;
    }

    if (sideQuestionKeys && matchesKeyCombo(e.nativeEvent, sideQuestionKeys)) {
      e.preventDefault();
      if (!sideChatSupported(provider)) {
        toast.info(sideChatUnavailableMessage(provider));
        return;
      }
      const next = withBtwPrefix(draft);
      onDraftChange(next);
      requestAnimationFrame(() => {
        const el = textareaRef.current;
        if (el) el.setSelectionRange(next.length, next.length);
      });
      return;
    }

    if (busy && showStopButton && isInterruptKey(e.nativeEvent, interruptKeys, draft)) {
      interruptUnlessClaimed(e.nativeEvent, onStop);
      return;
    }

    if (e.key === "Enter" && !e.shiftKey) {
      if (softwareKeyboardOpen && !e.ctrlKey && !e.metaKey) return;
      e.preventDefault();
      if (canSubmit) submit(e.ctrlKey);
    }
  };

  const handleTextareaChange = (
    e: React.ChangeEvent<HTMLTextAreaElement>,
  ) => {
    const value = e.target.value;
    const cursor = e.target.selectionStart ?? value.length;
    recordCaret(e.target);
    onDraftChange(value);
    if (composingRef.current) return;
    const slashHit = findSlashContextAtCursor(value, cursor);
    const mentionHit = findMentionAtCursor(value, cursor);
    if (slashHit) {
      setSlashAnchor(slashHit);
      if (mentionAnchor) closeMention();
      if (attachOpen) closeAttachPopup();
    } else if (mentionHit) {
      setMentionAnchor(mentionHit);
      if (slashAnchor) {
        setSlashAnchor(null);
        slashHighlight.set(null);
      }
      if (attachOpen) closeAttachPopup();
    } else {
      if (slashAnchor) {
        setSlashAnchor(null);
        slashHighlight.set(null);
      }
      if (mentionAnchor) closeMention();
    }
  };

  const handleSelect = (e: React.SyntheticEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    recordCaret(el);
    if (composingRef.current) return;
    const cursor = el.selectionStart ?? 0;
    const slashHit = findSlashContextAtCursor(el.value, cursor);
    const mentionHit = findMentionAtCursor(el.value, cursor);
    if (slashHit) {
      if (
        !slashAnchor ||
        slashHit.start !== slashAnchor.start ||
        slashHit.query !== slashAnchor.query ||
        slashHit.command !== slashAnchor.command
      ) {
        setSlashAnchor(slashHit);
      }
      if (mentionAnchor) closeMention();
      return;
    }
    if (mentionHit) {
      if (
        !mentionAnchor ||
        mentionHit.start !== mentionAnchor.start ||
        mentionHit.query !== mentionAnchor.query
      ) {
        if (mentionAnchor && mentionHit.start !== mentionAnchor.start) {
          mentionHighlightPinnedRef.current = false;
        }
        setMentionAnchor(mentionHit);
      }
      if (slashAnchor) closeSlash();
      return;
    }
    if (slashAnchor !== null) closeSlash();
    if (mentionAnchor !== null) closeMention();
  };

  const sessionSettings = {
    hermesThreadId: threadId,
    hermesProjectPath: cwd,
    customAgentsAllowed,
    provider,
    model,
    permissionMode,
    effort,
    contextWindow,
    serviceTier,
    activeModel,
    effortLabelMap,
    permissionModes,
    ultrathinkInBodyText,
    showProviderPicker,
    mode,
    onProviderModelChange,
    onModelChange,
    onPermissionModeChange,
    onEffortChange,
    onContextWindowChange,
    onServiceTierChange,
    configurationDisabled: !configurationEnabled,
    modelPickerOpenSignal,
    permissionPickerOpenSignal,
  };
  const footerExtras = {
    contextUsage,
    contextUsageSeedMaxTokens,
    contextUsageProviderLabel,
    workflowsOpen,
    onWorkflowsClick:
      workspaceId && workflowsAvailable && workflowButton
        ? () => useUIStore.getState().setRightPanelTab(workspaceId, "workflows")
        : undefined,
  };

  const attachmentMenu = attachOpen && attachSubmode === "issue" ? (
    <div
      data-testid="composer-issue-picker"
      className={mobileLayout ? "min-h-0 flex-1" : "absolute bottom-full left-0 right-0 z-50 mb-2 overflow-hidden rounded-lg bg-popover shadow-float"}
      onMouseDown={mobileLayout ? undefined : (e) => e.preventDefault()}
    >
      <IssuePickerPanel
        projectPath={cwd ?? ""}
        open
        providerKind={providerKind}
        onSelect={(issue) => {
          insertInlineToken(`#${issue.number}`);
          onAttachIssue?.(issue);
          closeAttachPopup();
        }}
        onClose={closeAttachPopup}
      />
    </div>
  ) : attachOpen && attachSubmode === "pr" ? (
    <div
      data-testid="composer-pr-picker"
      className={mobileLayout ? "min-h-0 flex-1" : "absolute bottom-full left-0 right-0 z-50 mb-2 overflow-hidden rounded-lg bg-popover shadow-float"}
      onMouseDown={mobileLayout ? undefined : (e) => e.preventDefault()}
    >
      <PrPickerPanel
        projectPath={cwd ?? ""}
        open
        providerKind={providerKind}
        onSelect={(pr) => {
          // Stage 5 — `@!<n>` is the inline token convention
          // for PRs (one-char distinct from `@#<n>` issues).
          insertInlineToken(`!${pr.number}`);
          onAttachPr?.(pr);
          closeAttachPopup();
        }}
        onClose={closeAttachPopup}
      />
    </div>
  ) : (
    <ComposerCommandMenu
      open={attachOpen}
      inSheet={mobileLayout}
      items={visibleAttachItems}
      query={attachQuery}
      onQueryChange={setAttachQuery}
      onSelect={handleAttachPopupSelect}
      onEscape={handleAttachEscape}
      footerNote={attachPopupFooter}
      submode={attachSubmode}
      // Shift+Tab in the textarea cycles these modes; nothing
      // else names that shortcut.
      groupShortcuts={
        configurationEnabled ? MODE_CYCLE_SHORTCUT : undefined
      }
      headerSlot={
        footerLadder.configInMenu && provider !== "acp" && attachSubmode === "main" ? (
          <PermissionModePicker
            openSignal={permissionPickerOpenSignal}
            modes={permissionModes}
            value={permissionMode}
            onChange={onPermissionModeChange}
            disabled={!configurationEnabled || mode !== "default"}
          />
        ) : null
      }
      placeholder={
        attachSubmode === "file"
          ? "Filter files"
          : attachSubmode === "folder"
            ? "Filter folders"
            : attachSubmode === "mcp"
              ? "Filter servers"
              : attachSubmode === "session"
                ? "Filter chats"
                : "Search or type /"
      }
    />
  );

  return (
    <div data-composer-column className={cn(CHAT_COLUMN_OUTER, "pb-4")}>
      <div data-composer-dock className={cn(CHAT_COLUMN_INNER, COMPOSER_OVERLAY_CARD)}>
        {zone1Override !== null && zone1Override !== undefined ? (
          <div className="pb-1">{zone1Override}</div>
        ) : zone1Override === undefined && cwd ? (
          <div className="truncate px-1 pb-1.5 font-mono text-caption text-subtle-foreground">
            {cwd}
          </div>
        ) : null}
        {stripSlot ?? null}
        <ModeTab
          provider={provider}
          mode={mode === "default" ? null : (mode as ActivePillMode)}
          onRemove={handleModeTabLeave}
        />
        <div
          ref={wrapperRef}
          data-testid="composer-wrapper"
          data-drop-target={dropTarget || undefined}
          data-dragging={isDragging || undefined}
          onFocus={handleWrapperFocus}
          onDragOver={handleDragOver}
          onDragEnter={handleDragEnter}
          onDragLeave={handleDragLeave}
          onDrop={readOnly ? undefined : handleDrop}
          className={cn(
            "relative z-[1] flex flex-col",
            COMPOSER_CARD,
            isDragging && "border-foreground focus-within:border-foreground",
          )}
        >
          <input
            ref={imageInputRef}
            type="file"
            accept="image/png,image/jpeg,image/webp,image/gif"
            multiple
            className="hidden"
            data-testid="composer-image-file-input"
            onChange={async (e) => {
              const files = Array.from(e.target.files ?? []);
              for (const file of files) {
                if (onAttachImage) await onAttachImage(file);
              }
              e.target.value = "";
            }}
          />
          <StoreSlashCommandPopup
            items={filteredItems}
            highlight={slashHighlight}
            onHighlightChange={(id, source) => {
              if (source === "pointer") slashHighlight.set(id);
            }}
            onSelect={handleSlashSelect}
            open={slashOpen}
            footerNote={slashPopupFooter}
          />
          <StoreSlashCommandPopup
            items={mentionItems}
            highlight={mentionHighlight}
            onHighlightChange={(id, source) => {
              if (source === "pointer") {
                mentionHighlightPinnedRef.current = true;
              }
              mentionHighlight.set(id);
            }}
            onSelect={handleMentionPopupSelect}
            open={mentionOpen}
            footerNote={mentionPopupFooter}
          />
          {mobileLayout ? (
            <Sheet open={attachOpen} onOpenChange={(open) => { if (!open) closeAttachPopup(); }}>
              <MobilePickerContent
                title={ATTACH_TITLE[attachSubmode]}
                onDismiss={closeAttachPopup}
                onBack={attachSubmode === "main" ? undefined : handleAttachEscape}
              >
                {attachmentMenu}
              </MobilePickerContent>
            </Sheet>
          ) : attachmentMenu}
          <div data-testid="composer-body">
              {errorMessage && (
                <div
                  role="alert"
                  className="px-3.5 pt-3 text-label leading-tight text-bad"
                >
                  <span>Send failed: {errorMessage}. </span>
                  <span className="text-subtle-foreground">
                    {mobileLayout ? "Tap Send to try again." : "Press Enter to retry."}
                  </span>
                </div>
              )}
              {noticeMessage && (
                <div role="status" className="px-3.5 pt-3 text-label leading-tight text-muted-foreground">
                  {noticeMessage}
                  {noticeAction && (
                    <button type="button" onClick={noticeAction.onClick} className="ml-2 font-medium text-foreground underline underline-offset-2 hover:text-foreground">
                      {noticeAction.label}
                    </button>
                  )}
                </div>
              )}
              {unsupportedAcpImages && <p role="alert" className="px-3.5 pt-3 text-body-sm text-muted-foreground">This custom agent does not advertise image support. Remove image attachments to send a text prompt.</p>}
              {provider === "acp" && !customAgentsAllowed && <p role="alert" className="px-3.5 pt-3 text-body-sm text-muted-foreground">Custom agents are local-workspace only. Create a local chat to use this harness.</p>}
              {provider === "acp" && (acp.error || acp.loading || acp.warning) && <p role={acp.error ? "alert" : "status"} className="px-3.5 pt-3 text-body-sm text-muted-foreground">{acp.error ?? acp.warning ?? "Restoring custom agent identity…"}</p>}
              {(pendingCommand !== null ||
                stripAttachments.length > 0 ||
                (interrupted && !streaming && !sending && !!onContinueRun)) && (
                <div
                  data-testid="composer-attachment-strip"
                  className="flex flex-wrap gap-1.5 px-3 pt-3"
                >
                  {pendingCommand && (
                    <span
                      data-testid="composer-command-chip"
                      data-command-kind={pendingCommand.kind}
                      role="status"
                      className="inline-flex h-6 min-w-0 max-w-full items-center gap-1.5 rounded-sm bg-sel px-2 text-label text-foreground"
                    >
                      {pendingCommand.kind === "skill" ? (
                        <BookOpen className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                      ) : (
                        <SquareSlash className="size-3 shrink-0 text-muted-foreground" aria-hidden />
                      )}
                      <span className="shrink-0 font-medium">
                        Runs <span className="font-mono">{pendingCommand.token}</span>
                      </span>
                      {!pendingCommand.args && pendingCommand.argumentHint && (
                        <span data-command-arguments className="shrink-0 text-subtle-foreground">
                          {pendingCommand.argumentHint}
                        </span>
                      )}
                      {pendingCommand.description && (
                        <span className="truncate text-subtle-foreground">
                          · {pendingCommand.description}
                        </span>
                      )}
                    </span>
                  )}
                  {interrupted && !streaming && !sending && onContinueRun && (
                    <button
                      type="button"
                      data-testid="composer-continue-run-chip"
                      onClick={onContinueRun}
                      className="inline-flex h-6 items-center gap-1.5 rounded-sm px-2 text-label font-medium text-foreground ring-1 ring-inset ring-line-strong transition-colors duration-100 hover:bg-sel"
                    >
                      <RotateCw className="size-3 text-muted-foreground" aria-hidden />
                      <span>Continue run</span>
                    </button>
                  )}
                  {stripAttachments.length > 0 && (
                    <AttachmentGroup attachments={stripAttachments}>
                      {stripAttachments.map((attachment) => (
                        <AttachmentChip
                          key={attachment.id}
                          attachment={attachment}
                          onRetryUpload={
                            mobileLayout && threadId && attachment.kind === "image" &&
                            attachment.resolvedImage && attachment.metadata.error && !attachment.stagedImage
                              ? () => retryImageStaging(threadId, attachment.id)
                              : undefined
                          }
                          onRemove={(id) => {
                            if (
                              attachment.kind === "session" &&
                              attachment.metadata.mentionToken
                            ) {
                              onDraftChange(
                                removeSessionMentionToken(
                                  draft,
                                  attachment.metadata.mentionToken,
                                ),
                              );
                            }
                            onRemoveAttachment?.(id);
                          }}
                          onToggleExpand={
                            attachment.kind === "pr" && onToggleExpandPr
                              ? (id) => onToggleExpandPr(id)
                              : undefined
                          }
                        />
                      ))}
                    </AttachmentGroup>
                  )}
                </div>
              )}
              {showImageSizeWarning && (
                <div
                  data-testid="composer-image-size-warning"
                  className="px-3.5 pt-1.5 text-caption text-muted-foreground"
                >
                  Total image size: {(totalImageBytes / 1024 / 1024).toFixed(1)} MB
                  — consider reducing for faster requests
                </div>
              )}
              {showCountSoftWarning && (
                <div
                  data-testid="composer-attachment-count-warning"
                  className="px-3.5 pt-1.5 text-caption text-muted-foreground"
                >
                  {stagedCount} attachments — consider trimming for cleaner prompts
                </div>
              )}
              {showCountHardWarning && (
                <div
                  data-testid="composer-attachment-count-hardcap"
                  className="px-3.5 pt-1.5 text-caption text-bad"
                >
                  {stagedCount} attachments — limit reached. Remove some to add
                  more.
                </div>
              )}
              <div className="relative">
                {showHighlights && <div
                  ref={mirrorRef}
                  aria-hidden
                  data-testid="composer-highlight-mirror"
                  className={cn(
                    "pointer-events-none absolute inset-0",
                    COMPOSER_TEXT_LAYOUT,
                    "whitespace-pre-wrap break-words text-foreground",
                    "overflow-y-auto",
                    "no-scrollbar",
                  )}
                >
                  {highlightSegments.map((seg, i) => {
                    if (seg.kind === "command") {
                      return (
                        <span
                          key={i}
                          data-testid={`composer-command-token-${seg.name}`}
                          data-command-kind={seg.commandKind}
                          className="rounded-sm bg-sel text-foreground"
                        >
                          {seg.text}
                        </span>
                      );
                    }
                    if (seg.kind === "skill") {
                      return (
                        <span
                          key={i}
                          data-testid={`composer-skill-token-${seg.name}`}
                          className="rounded-sm bg-sel text-foreground"
                        >
                          {seg.text}
                        </span>
                      );
                    }
                    if (seg.kind === "attachment") {
                      return (
                        <span
                          key={i}
                          data-testid={`composer-attachment-token-${seg.basename}`}
                          data-loading={seg.isLoading || undefined}
                          data-error={seg.hasError || undefined}
                          data-tint={seg.hasError ? "destructive" : "neutral"}
                          className={cn(
                            "rounded-sm bg-sel text-muted-foreground",
                            seg.isLoading && "text-subtle-foreground",
                            seg.hasError && "bg-bad-soft text-bad",
                          )}
                        >
                          {seg.text}
                        </span>
                      );
                    }
                    if (seg.kind === "session-attachment") {
                      return (
                        <span
                          key={i}
                          data-testid={`composer-session-token-${seg.ref}`}
                          data-provider={seg.provider}
                          data-loading={seg.isLoading || undefined}
                          data-error={seg.hasError || undefined}
                          className={cn(
                            "rounded-sm bg-sel text-muted-foreground",
                            seg.isLoading && "text-subtle-foreground",
                            seg.hasError && "bg-bad-soft text-bad",
                          )}
                        >
                          {seg.text}
                        </span>
                      );
                    }
                    if (seg.kind === "issue-attachment") {
                      return (
                        <span
                          key={i}
                          data-testid={`composer-issue-token-${seg.ref}`}
                          data-state={seg.state}
                          data-loading={seg.isLoading || undefined}
                          data-error={seg.hasError || undefined}
                          className={cn(
                            "rounded-sm",
                            seg.state === "open"
                              ? "bg-ok-soft text-ok"
                              : "bg-sel text-muted-foreground",
                            seg.isLoading && "text-subtle-foreground",
                            seg.hasError && "bg-bad-soft text-bad",
                          )}
                        >
                          {seg.text}
                        </span>
                      );
                    }
                    if (seg.kind === "pr-attachment") {
                      const stateClass =
                        seg.state === "open"
                          ? "bg-ok-soft text-ok"
                          : seg.state === "merged"
                            ? "bg-sel text-chart-4"
                            : "bg-sel text-muted-foreground";
                      return (
                        <span
                          key={i}
                          data-testid={`composer-pr-token-${seg.ref}`}
                          data-state={seg.state}
                          data-loading={seg.isLoading || undefined}
                          data-error={seg.hasError || undefined}
                          className={cn(
                            "rounded-sm",
                            stateClass,
                            seg.isLoading && "text-subtle-foreground",
                            seg.hasError && "bg-bad-soft text-bad",
                          )}
                        >
                          {seg.text}
                        </span>
                      );
                    }
                    return <Fragment key={i}>{seg.text}</Fragment>;
                  })}
                  {draft.endsWith("\n") || draft === "" ? "​" : null}
                  {argumentGhost !== null && (
                    <span
                      aria-hidden
                      data-testid="composer-argument-ghost"
                      className={COMPOSER_PLACEHOLDER_COLOR}
                    >
                      {argumentGhost}
                    </span>
                  )}
                </div>}
                <textarea
                  ref={textareaRef}
                  data-composer-input
                  value={draft}
                  readOnly={readOnly}
                  onChange={readOnly ? undefined : handleTextareaChange}
                  onSelect={handleSelect}
                  onScroll={handleTextareaScroll}
                  onKeyDown={readOnly ? undefined : handleKeyDown}
                  onBlur={arrowNavigation.cancel}
                  onPaste={readOnly ? undefined : handlePasteImage}
                  onCompositionStart={() => {
                    composingRef.current = true;
                  }}
                  onCompositionEnd={(e) => {
                    composingRef.current = false;
                    const el = e.currentTarget;
                    const cursor = el.selectionStart ?? el.value.length;
                    const slashHit = findSlashContextAtCursor(el.value, cursor);
                    const mentionHit = findMentionAtCursor(el.value, cursor);
                    if (slashHit) {
                      setSlashAnchor(slashHit);
                      if (mentionAnchor) closeMention();
                    } else if (mentionHit) {
                      setMentionAnchor(mentionHit);
                      if (slashAnchor) closeSlash();
                    } else {
                      closeSlash();
                      closeMention();
                    }
                  }}
                  placeholder={placeholderText}
                  rows={1}
                  className={cn(
                    // `block` is load-bearing: a `<textarea>` defaults to
                    // `inline-block`, so it sits on a line box and its
                    // vertical position is resolved via baseline alignment.
                    // The mirror behind it is an absolutely-positioned block
                    // pinned to the container top. Baseline-aligned inline
                    // boxes are computed differently across rendering engines
                    // (notably WebKitGTK, which powers the desktop build) than
                    // Chromium, which drifts the caret/selection off the
                    // painted text. Forcing `block` pins the textarea to the
                    // container top on every engine so the two layers stay
                    // glued, and drops the phantom line-box descent that
                    // otherwise made this box a few px too tall.
                    "relative block w-full resize-none bg-transparent",
                    COMPOSER_TEXT_LAYOUT,
                    "[field-sizing:content] caret-foreground",
                    showHighlights ? "text-transparent" : "text-foreground",
                    "placeholder:text-subtle-foreground",
                    "outline-none",
                  )}
                  style={{
                    minHeight: `${textareaMinPx}px`,
                    maxHeight: mobileLayout ? `min(${MAX_ROWS_APPROX_PX}px, var(--composer-text-limit, 100dvh))` : `${MAX_ROWS_APPROX_PX}px`,
                  }}
                />
              </div>
          </div>
          {dropTarget ? (
            <div
              data-testid="composer-drop-target"
              className="flex h-7 shrink-0 items-center justify-center text-label text-muted-foreground"
            >
              Drop images to attach
            </div>
          ) : null}
          <Slot area={COMPOSER_ACCESSORY_AREA} props={{ workspaceId, threadId }} variant="block" />
          {mobileQueueEdit ? (
            <div data-testid="composer-controls-row" className="flex items-center justify-end gap-2">
              <button
                type="button"
                aria-label="Cancel editing queued message"
                className="rounded-full px-4 font-medium active:bg-sel"
                onClick={onCancelQueueEdit}
              >
                Cancel
              </button>
              <button
                type="button"
                aria-label="Save queued message"
                className="rounded-full bg-primary px-5 font-semibold text-primary-foreground disabled:opacity-50"
                disabled={!canSubmit}
                onClick={() => {
                  textareaRef.current?.blur();
                  onSubmit();
                }}
              >
                Save
              </button>
            </div>
          ) : (
            <ComposerFooter
              {...sessionSettings}
              {...footerExtras}
              streaming={busy}
              delivery={delivery.delivery}
              sendAction={sendAction}
              supportsSteering={supportsSteering}
              // Queue / steer / interrupt only matters once there is
              // something to send, so the resting toolbar stays quiet.
              onDeliveryChange={streaming && draft.trim().length > 0 ? (value) => {
                onDraftChange(withMessageDelivery(draft, value));
                requestAnimationFrame(() => textareaRef.current?.focus());
              } : undefined}
              canSubmit={canSubmit}
              hasDraft={delivery.text.length > 0}
              showStopButton={showStopButton}
              onSubmit={() => submit()}
              onBackgroundSubmit={onBackgroundSubmit ? () => submit(true) : undefined}
              onStop={onStop}
              controlsDisabled={!sessionReady}
              onAttachClick={handleAttachClick}
              // The workflows panel in the `+` menu works without a session.
              attachDisabled={!sessionReady && !(workspaceId && workflowsAvailable)}
              attachOpen={attachOpen}
              gap={
                onCancelQueueEdit ? (
                  <span className="truncate text-label leading-none text-subtle-foreground">
                    Enter to save the queued message · Esc to cancel
                  </span>
                ) : showDeliveryHint && deliveryHint ? (
                  <span className="truncate text-label leading-none text-subtle-foreground">
                    {deliveryHint}
                  </span>
                ) : null
              }
              gapRef={footerGapRef}
              modelLeafLabel={footerLadder.leafModelLabel}
              modelIconOnly={footerLadder.modelIconOnly}
              effortIconOnly={footerLadder.effortIconOnly}
              accessIconOnly={footerLadder.accessIconOnly}
              configInMenu={footerLadder.configInMenu}
            />
          )}
        </div>
        {belowComposerSlot ?? null}
        <Slot area={COMPOSER_FOOTER_AREA} props={{ workspaceId, threadId }} variant="block" />
      </div>
      {provider === "codex" && <HooksManager open={hooksOpen} onOpenChange={setHooksOpen} cwd={cwd ?? null} threadId={threadId ?? null} />}
      <ProviderCommandsDialog open={helpOpen} onOpenChange={setHelpOpen} providerLabel={sessionProviderLabel(provider)} items={allSlashItems} loading={skillsLoading || providerCommandsEntry.loading} error={providerCommandsEntry.error ?? skillsError ?? skillAdapterError ?? null} onSelect={(item) => {
        if (item.id === "btw") {
          if (!item.disabled) onDraftChange(withBtwPrefix(draft));
          requestAnimationFrame(() => textareaRef.current?.focus());
        } else if (item.id.startsWith("skill:") || item.id.startsWith("provider-command:") || item.id.startsWith("delivery:") || item.id === "workflow") {
          onDraftChange(`${item.command} ${draft}`);
          requestAnimationFrame(() => textareaRef.current?.focus());
        }
        item.onSelect();
      }} />
    </div>
  );
}

function formatMcpRowStatus(
  runtime: import("@/tauri/commands").McpServerRuntime | undefined,
  isOff: boolean,
): string {
  if (isOff) return "disabled";
  if (!runtime) return "discovered";
  switch (runtime.status.kind) {
    case "running":
      return `${runtime.status.toolCount} tool${
        runtime.status.toolCount === 1 ? "" : "s"
      } running`;
    case "starting":
      return "starting…";
    case "stopping":
      return "stopping…";
    case "errored":
      return `errored — ${runtime.status.message}`;
    case "stopped":
      return "stopped";
    case "discovered":
      return "discovered";
    case "needsApproval":
      return "needs approval in Settings";
  }
}

const COMPOSER_TEXT_LAYOUT = "px-3.5 pt-3 pb-2 conversation-text leading-relaxed";

const COMPOSER_PLACEHOLDER_COLOR = "text-subtle-foreground";

function placeholderForMode(mode: ChatMode, isDraft: boolean): string {
  switch (mode) {
    case "plan":
      return "Plan and design before coding…";
    case "ask":
      return "Ask about the code…";
    case "debug":
      return "Debug and troubleshoot issues…";
    case "default":
      return isDraft
        ? "Describe what you want the agent to do…"
        : "Reply or steer the agent…";
  }
}
