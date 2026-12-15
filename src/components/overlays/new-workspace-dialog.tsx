import { Kbd } from "@/components/ui/kbd";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { useState, useEffect, useId, useRef, useMemo, useCallback } from "react";
import { cn } from "@/lib/utils";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Textarea } from "@/components/ui/textarea";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { basename } from "@/lib/path";
import { BranchPicker } from "./branch-picker";
import { WorkspaceAttachmentChip } from "./workspace-attachment-chip";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  GitPullRequest,
  ArrowUp,
  ChevronDown,
  Check,
  Paperclip,
  X,
  CircleDot,
  FolderOpen,
} from "lucide-react";
import { toast } from "@/lib/toast";
import { saveWorkspacePrompt } from "@/lib/workspace-prompt-handoff";
import { PartialPresetLaunchError } from "@/lib/partial-preset-launch";
import { focusConfirmedPresetTab, partialPresetStatusMessage, type ConfirmedPresetTabState } from "@/lib/confirmed-preset-tabs";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { useUIStore } from "@/stores/ui-store";
import { PresetIcon } from "@/components/icons/preset-icon";
import { ProjectPicker } from "./project-picker";
import { resolveProvider } from "@/lib/source-control";
import { IssuePickerPanel } from "@/components/github/issue-picker";
import { PrPickerPanel } from "@/components/github/pr-picker";
import { useDefaultBranch } from "@/components/layout/default-branch-cache";
import {
  listBranches,
  listBranchesDetailed,
  listWorktrees,
  getGitBranchInfo,
  gitFetchPrune,
  createWorkspace,
  createEmptyWorkspace,
  createTab,
  createWorktreeWorkspaceResult,
  importWorktreeWorkspace,
  activateWorkspace,
  activateTab,
  getPresets,
  checkIsGitRepo,
  dbAddRecentProject,
  generateBranchName,
  generateRandomBranchName,
  listPullRequests,
  pasteClipboardImageToFile,
  suggestIssueBranchName,
  linkWorkspaceIssue,
  getGithubIssueByPath,
  applyPreset,
  renameWorkspace,
} from "@/tauri/commands";
import { fetchProviderAuth } from "@/lib/provider-auth";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { pickFiles } from "@/lib/file-dialog";
import { autoNameWorkspace } from "@/lib/agent-chat/materialize";
import { utilitySelectionFromStores } from "@/lib/utility-agent";
import type { TerminalPreset, WorktreeInfo, BranchDetail, PullRequestInfo, GitHubIssue, LinkedIssue, ModelSelection, NewWorkspaceDraft } from "@/tauri/types";
import { LaunchModelPicker } from "./launch-model-picker";
import { LaunchReasoningPicker } from "./launch-reasoning-picker";
import {
  detectLaunchFamily,
  familyToProviderKind,
  GEMINI_MODELS,
  parseBakedModel,
  REASONING_FLAG_FAMILIES,
  type LaunchModel,
  type ReasoningOption,
} from "@/lib/launch-models";
import {
  refreshProviderCapabilitiesForIntent,
  selectProviderCapabilitiesLoaded,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";
import {
  useLaunchGeminiModels,
  useLaunchGeminiModelsInit,
} from "@/stores/gemini-models-store";
import { randomUUID } from "@/lib/uuid";
import { describeError } from "@/lib/describe-error";

const ISSUE_BODY_MAX_CHARS = 10_000;

export function buildPromptWithIssueContext(
  userPrompt: string,
  issue: Pick<LinkedIssue, "number" | "title" | "state" | "labels"> | null,
  issueBody: string | null,
  providerName = "GitHub",
): string {
  if (!issue) return userPrompt;

  const lines: string[] = [
    `The following ${providerName} issue is linked to this workspace:`,
    "",
    `Issue #${issue.number}: ${issue.title}`,
    `Status: ${issue.state}`,
  ];
  if (issue.labels.length > 0) {
    lines.push(`Labels: ${issue.labels.join(", ")}`);
  }
  if (issueBody) {
    const truncated =
      issueBody.length > ISSUE_BODY_MAX_CHARS
        ? issueBody.slice(0, ISSUE_BODY_MAX_CHARS) + "\n...[truncated]"
        : issueBody;
    lines.push("", "Description:", truncated);
  }
  lines.push("", "---", "");

  return lines.join("\n") + userPrompt;
}

async function applyTypedWorkspaceName(
  workspaceId: string,
  typedName: string,
): Promise<void> {
  const name = typedName.trim();
  if (!name) return;
  await renameWorkspace(workspaceId, name).catch((err) => {
    console.warn(
      "[new-workspace-dialog] workspace rename failed (non-fatal):",
      err,
    );
  });
}

export function branchNameError(name: string): string | null {
  const branch = name.trim();
  if (!branch) return null;
  if (/\s/.test(branch)) return "Branch names can't contain spaces";
  // eslint-disable-next-line no-control-regex
  if (/[~^:?*[\\\x00-\x1f\x7f]/.test(branch)) {
    return "Branch names can't contain ~ ^ : ? * [ or \\";
  }
  if (branch.includes("..")) return "Branch names can't contain ..";
  if (branch === "@" || branch.includes("@{")) {
    return "Branch names can't be @ or contain @{";
  }
  if (branch === "HEAD") return "HEAD is reserved by git";
  if (branch.startsWith("-")) return "Branch names can't start with -";
  if (branch.startsWith("/") || branch.endsWith("/") || branch.includes("//")) {
    return "Branch names can't start or end with / or contain //";
  }
  if (branch.endsWith(".")) return "Branch names can't end with .";
  for (const part of branch.split("/")) {
    if (part.startsWith(".")) return "No part of a branch name can start with .";
    if (part.endsWith(".lock")) return "No part of a branch name can end with .lock";
  }
  return null;
}

async function runCreate(
  closeDialog: () => void,
  displayName: string,
  draft: NewWorkspaceDraft,
  create: () => Promise<string | null>,
): Promise<void> {
  const ui = useUIStore.getState();
  const reopened = ui.newWorkspaceDraft;
  if (reopened) {
    for (const pw of ui.pendingWorkspaces) {
      if (pw.draft === reopened) ui.removePendingWorkspace(pw.id);
    }
  }
  closeDialog();
  const tempId = randomUUID();
  ui.addPendingWorkspace({
    id: tempId,
    name: displayName,
    projectPath: draft.projectDir,
    status: "creating",
    draft,
  });

  let wsId: string | null;
  try {
    wsId = await create();
  } catch (err) {
    const message = describeError(err);
    ui.failPendingWorkspace(tempId, message);
    toast.error(`Couldn't create workspace: ${message}`, {
      action: {
        label: "Reopen",
        onClick: () => useUIStore.getState().reopenPendingWorkspace(tempId),
      },
    });
    return;
  }

  ui.removePendingWorkspace(tempId);
  if (wsId) {
    await activateWorkspace(wsId).catch((err) => {
      toast.error(`Couldn't open workspace: ${describeError(err)}`);
    });
  }
}

interface Props {
  open: boolean;
  onOpenChange: (open: boolean) => void;
}

const FIELD_LABEL_CLASS = "w-14 shrink-0 text-label text-subtle-foreground";

export function NewWorkspaceDialog({ open, onOpenChange }: Props) {
  const mobile = useMobileLayout();
  const nameFieldId = useId();
  const branchFieldId = useId();
  const appState = useAppStore((s) => s.appState);
  const activeWorkspaceId = useAppStore(selectActiveWorkspaceId);
  const activeWs = appState?.workspaces.find(
    (w) => w.workspace_id === activeWorkspaceId,
  );
  const storeProjectDir = useUIStore((s) => s.newWorkspaceProjectDir);
  const newWorkspaceDraft = useUIStore((s) => s.newWorkspaceDraft);
  const lastSelectedAgentId = useUIStore((s) => s.lastSelectedAgentId);
  const setLastSelectedAgentId = useUIStore((s) => s.setLastSelectedAgentId);
  const setLastModelSelection = useUIStore((s) => s.setLastModelSelection);

  const claudeCaps = useProviderCapabilities((s) => s.claude);
  const codexCaps = useProviderCapabilities((s) => s.codex);
  const opencodeCaps = useProviderCapabilities((s) => s.opencode);

  const geminiModels = useLaunchGeminiModels((s) => s.models);
  useLaunchGeminiModelsInit();

  const defaultDir =
    storeProjectDir || activeWs?.project_root || activeWs?.cwd || "";

  const [projectDir, setProjectDir] = useState(defaultDir);
  const [workspaceName, setWorkspaceName] = useState("");
  const [branchName, setBranchName] = useState("");
  const [prompt, setPrompt] = useState("");
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(
    lastSelectedAgentId || "builtin-claude",
  );
  const [modelSelection, setModelSelection] = useState<ModelSelection>({
    model: null,
    reasoning: null,
    context: null,
  });
  const [baseBranch, setBaseBranch] = useState("main");
  const userPickedBaseRef = useRef(false);
  const [attachments, setAttachments] = useState<string[]>([]);
  const [linkedIssue, setLinkedIssue] = useState<GitHubIssue | null>(null);
  const [issuePickerOpen, setIssuePickerOpen] = useState(false);
  const [prPickerOpen, setPrPickerOpen] = useState(false);
  const [branchAutoFilled, setBranchAutoFilled] = useState(false);
  const [branchMode, setBranchMode] = useState<"create_new" | "open_existing">("create_new");
  const [openExistingBranch, setOpenExistingBranch] = useState<string | null>(null);

  const [presets, setPresets] = useState<TerminalPreset[]>([]);
  const [localBranches, setLocalBranches] = useState<string[]>([]);
  const [remoteBranches, setRemoteBranches] = useState<string[]>([]);
  const [detailedBranches, setDetailedBranches] = useState<BranchDetail[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(false);
  const [branchesSyncing, setBranchesSyncing] = useState(false);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [currentBranch, setCurrentBranch] = useState<string | null>(null);
  const [isGitRepo, setIsGitRepo] = useState<boolean | null>(null);
  const [prBranches, setPrBranches] = useState<Set<string>>(new Set());
  const [providerUsable, setProviderUsable] = useState(false);

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const issuePickerRef = useRef<HTMLDivElement>(null);
  const prPickerRef = useRef<HTMLDivElement>(null);

  const prevProjectDirRef = useRef(projectDir);

  const prevOpenRef = useRef(false);
  const hydratedDraftRef = useRef<NewWorkspaceDraft | null>(null);
  const restoredModelRef = useRef<{
    agentId: string | null;
    selection: ModelSelection;
  } | null>(null);
  let renderProjectDir = projectDir;
  if (
    open &&
    (!prevOpenRef.current ||
      (newWorkspaceDraft !== null &&
        newWorkspaceDraft !== hydratedDraftRef.current))
  ) {
    const draft = newWorkspaceDraft;
    hydratedDraftRef.current = draft;
    const dir =
      draft?.projectDir ??
      (storeProjectDir || activeWs?.project_root || activeWs?.cwd || "");
    if (projectDir !== dir) setProjectDir(dir);
    renderProjectDir = dir;
    prevProjectDirRef.current = dir;
    setWorkspaceName(draft?.workspaceName ?? "");
    setBranchName(draft?.branchName ?? "");
    setPrompt(draft?.prompt ?? "");
    setSelectedAgentId(
      draft?.selectedAgentId ?? (lastSelectedAgentId || "builtin-claude"),
    );
    if (draft) setModelSelection(draft.modelSelection);
    restoredModelRef.current = draft
      ? { agentId: draft.selectedAgentId, selection: draft.modelSelection }
      : null;
    setBaseBranch(draft?.baseBranch ?? "main");
    userPickedBaseRef.current = draft !== null;
    setAttachments(draft?.attachments ?? []);
    setLinkedIssue(draft?.linkedIssue ?? null);
    setIssuePickerOpen(false);
    setPrPickerOpen(false);
    setBranchAutoFilled(draft?.branchAutoFilled ?? false);
    setBranchMode(draft?.branchMode ?? "create_new");
    setOpenExistingBranch(draft?.openExistingBranch ?? null);
  }
  prevOpenRef.current = open;

  const detectedDefaultBranch = useDefaultBranch(projectDir || null);

  useEffect(() => {
    if (!open) return;
    if (userPickedBaseRef.current) return;
    if (!detectedDefaultBranch) return;
    setBaseBranch(detectedDefaultBranch);
  }, [open, detectedDefaultBranch]);

  if (prevProjectDirRef.current !== renderProjectDir) {
    userPickedBaseRef.current = false;
    prevProjectDirRef.current = renderProjectDir;
  }

  useEffect(() => {
    if (!open || !projectDir) return;
    let cancelled = false;

    setIsGitRepo(null);
    setCurrentBranch(null);
    setLocalBranches([]);
    setRemoteBranches([]);
    setDetailedBranches([]);
    setBranchesLoading(true);
    setBranchesSyncing(false);
    setPrBranches(new Set());
    setProviderUsable(false);

    checkIsGitRepo(projectDir).then((isRepo) => {
      if (cancelled) return;
      setIsGitRepo(isRepo);
      if (!isRepo) { setBranchesLoading(false); return; }

      let listingSeq = 0;
      const loadBranches = () => {
        const seq = ++listingSeq;
        return Promise.all([
          listBranches(projectDir, false).catch(() => []),
          listBranches(projectDir, true).catch(() => []),
          listBranchesDetailed(projectDir).catch(() => []),
          listWorktrees(projectDir).catch(() => []),
          getGitBranchInfo(projectDir).catch(() => ({
            branch: null,
            ahead: 0,
            behind: 0,
          })),
        ]).then(([local, remote, detailed, wt, info]) => {
          if (cancelled || seq !== listingSeq) return;
          setLocalBranches(local);
          setRemoteBranches(remote.map((b) => b.replace(/^origin\//, "")));
          setDetailedBranches(detailed);
          setBranchesLoading(false);
          setWorktrees(wt);
          setCurrentBranch(info.branch);
        });
      };

      void loadBranches();
      setBranchesSyncing(true);
      gitFetchPrune(projectDir)
        .then(
          () => (cancelled ? undefined : loadBranches()),
          () => undefined,
        )
        .finally(() => {
          if (!cancelled) setBranchesSyncing(false);
        });

      fetchProviderAuth(projectDir)
        .then((status) => {
          if (cancelled) return;
          const usable = status.supported && status.installed;
          setProviderUsable(usable);
          if (!usable) return;
          listPullRequests(projectDir, "open")
            .then((prs) => {
              if (cancelled) return;
              const heads = new Set<string>();
              for (const pr of prs) {
                if (pr.head_branch) heads.add(pr.head_branch);
              }
              setPrBranches(heads);
            })
            .catch(() => {});
        })
        .catch(() => {});
    });

    getPresets()
      .then((snap) => {
        if (cancelled) return;
        const cliPresets = snap.presets.filter(
          (p) => p.pinned && p.kind === "cli",
        );
        setPresets(cliPresets);
        setSelectedAgentId((prev) => {
          if (prev && cliPresets.some((p) => p.id === prev)) return prev;
          return (
            cliPresets.find((p) => p.id === "builtin-claude")?.id ??
            cliPresets[0]?.id ??
            "builtin-claude"
          );
        });
      })
      .catch(() => {});

    return () => {
      cancelled = true;
    };
  }, [open, projectDir]);

  useEffect(() => {
    if (open) {
      setTimeout(() => textareaRef.current?.focus(), 100);
    }
  }, [open]);

  const branchWorkspaceMap = useMemo(() => {
    const map = new Map<string, string>();
    if (appState && projectDir) {
      for (const ws of appState.workspaces) {
        if (
          ws.git_branch &&
          (ws.project_root === projectDir || ws.cwd === projectDir)
        ) {
          map.set(ws.git_branch, ws.workspace_id);
        }
      }
    }
    return map;
  }, [appState, projectDir]);

  const existingWorkspaceForBranch = useMemo(() => {
    if (branchMode !== "create_new") return undefined;
    const branch = branchName.trim();
    return branch ? branchWorkspaceMap.get(branch) : undefined;
  }, [branchMode, branchName, branchWorkspaceMap]);

  const handleOpenExistingWorkspace = useCallback(
    async (wsId: string) => {
      onOpenChange(false);
      await activateWorkspaceInteraction(wsId);
    },
    [onOpenChange],
  );

  // Worktree paths already owned by a Codemux workspace. Used to filter
  // `git worktree list` so "Open ↵ <branch>" doesn't try to re-import a
  // worktree that's already attached to another workspace row.
  const existingWorktreePaths = useMemo(() => {
    const set = new Set<string>();
    for (const ws of appState?.workspaces ?? []) {
      if (ws.worktree_path) set.add(ws.worktree_path);
    }
    return set;
  }, [appState]);

  const allBranches = useMemo(() => {
    const set = new Set([...localBranches, ...remoteBranches]);
    return Array.from(set).sort();
  }, [localBranches, remoteBranches]);

  const projectWorkspaceId = useMemo(() => {
    if (!appState || !projectDir) return null;
    const ws = appState.workspaces.find(
      (w) => w.project_root === projectDir || w.cwd === projectDir,
    );
    return ws?.workspace_id ?? null;
  }, [appState, projectDir]);

  const projectProviderKind = useMemo(() => {
    if (!appState || !projectDir) return null;
    const ws = appState.workspaces.find(
      (w) => w.project_root === projectDir || w.cwd === projectDir,
    );
    return ws?.provider_kind ?? null;
  }, [appState, projectDir]);

  const repoSupported = providerUsable;

  const selectedAgent = useMemo(
    () => presets.find((p) => p.id === selectedAgentId) ?? null,
    [presets, selectedAgentId],
  );

  const launchFamily = useMemo(
    () => detectLaunchFamily(selectedAgent?.commands?.[0]),
    [selectedAgent],
  );
  const launchProviderKind = launchFamily
    ? familyToProviderKind(launchFamily)
    : null;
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

  const launchCapsModel = useMemo(() => {
    if (!launchCaps) return null;
    return (
      launchCaps.models.find((m) => m.id === modelSelection.model) ?? null
    );
  }, [launchCaps, modelSelection.model]);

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
    !capsReady ||
    reasoningOptions.some((o) => o.value === modelSelection.reasoning)
      ? modelSelection.reasoning
      : null;
  const effectiveContext =
    !capsReady ||
    launchContextOptions.some((o) => o.value === modelSelection.context)
      ? modelSelection.context
      : null;

  useEffect(() => {
    if (!open || !launchProviderKind) return;
    void refreshProviderCapabilitiesForIntent(launchProviderKind);
  }, [open, launchProviderKind]);

  const presetsLoaded = presets.length > 0;
  useEffect(() => {
    if (!open || !presetsLoaded) return;
    const restored = restoredModelRef.current;
    restoredModelRef.current = null;
    if (restored && restored.agentId === selectedAgentId) {
      setModelSelection(restored.selection);
      return;
    }
    const cmd = presets.find((p) => p.id === selectedAgentId)?.commands?.[0];
    const family = detectLaunchFamily(cmd);
    if (!family) {
      setModelSelection({ model: null, reasoning: null, context: null });
      return;
    }
    const remembered = useUIStore.getState().lastModelSelections[family];
    if (remembered) {
      setModelSelection({
        model: remembered.model ?? null,
        reasoning: remembered.reasoning ?? null,
        context: remembered.context ?? null,
      });
    } else {
      setModelSelection({
        model: parseBakedModel(cmd),
        reasoning: null,
        context: null,
      });
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, selectedAgentId, presetsLoaded]);

  const handleTextareaChange = (e: React.ChangeEvent<HTMLTextAreaElement>) => {
    setPrompt(e.target.value);
    const ta = e.target;
    ta.style.height = "auto";
    ta.style.height = `${Math.min(Math.max(ta.scrollHeight, 76), 192)}px`;
  };

  // Accept clipboard images alongside the paperclip-attach flow.
  //
  // Linux/WebKit2GTK strips image payloads from the standard `paste`
  // event for security reasons, so we cannot read clipboard images
  // from JS at all. We delegate the entire flow to Rust: a single
  // `paste_clipboard_image_to_file` command reads the OS clipboard,
  // encodes a real PNG, writes it to the codemux temp dir, and
  // returns just the file path. The image bytes never cross the IPC
  // boundary, which keeps Ctrl+V snappy even for large screenshots.
  //
  // The downstream attachment pipeline already takes filesystem
  // paths (the paperclip flow opens a file picker), so the returned
  // path drops straight into the existing `attachments` array. Chip
  // rendering, X-to-remove, and prompt inlining at submit stay
  // identical to a file-picked image.
  const handlePasteImage = useCallback(
    async (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
      let path: string;
      try {
        path = await pasteClipboardImageToFile();
      } catch {
        return;
      }

      if (!path) return;

      e.preventDefault();

      setAttachments((prev) => {
        if (prev.includes(path)) return prev;
        return [...prev, path];
      });
    },
    [],
  );

  const handleIssueSelect = useCallback(
    async (issue: GitHubIssue) => {
      setLinkedIssue(issue);
      if (branchMode === "create_new" && (!branchName.trim() || branchAutoFilled)) {
        try {
          const suggested = await suggestIssueBranchName(issue.number, issue.title);
          setBranchName(suggested);
          setBranchAutoFilled(true);
        } catch {
          // Non-blocking — user can type their own
        }
      }
    },
    [branchName, branchAutoFilled, branchMode],
  );

  const handlePrSelect = useCallback((pr: PullRequestInfo) => {
    if (pr.head_branch) {
      setBranchName(pr.head_branch);
      setBranchAutoFilled(false);
    }
  }, []);

  const handleOpenExisting = useCallback((branch: string) => {
    setBranchMode("open_existing");
    setOpenExistingBranch(branch);
    setBranchName("");
  }, []);

  const attachesToRoot = (branch: string) =>
    branch === currentBranch ||
    (detectedDefaultBranch
      ? branch === detectedDefaultBranch
      : branch === "main" || branch === "master");

  const branchError =
    branchMode === "create_new" && isGitRepo !== false
      ? branchNameError(branchName)
      : null;
  const canSubmit = !!projectDir && !branchError;

  const snapshotDraft = (): NewWorkspaceDraft => ({
    projectDir,
    workspaceName,
    branchName,
    branchAutoFilled,
    prompt,
    attachments,
    linkedIssue,
    selectedAgentId,
    modelSelection,
    baseBranch,
    branchMode,
    openExistingBranch,
  });
  const closeDialog = () => onOpenChange(false);

  const handleSubmit = async () => {
    if (!projectDir || branchError) return;

    const draft = snapshotDraft();

    let userPrompt = attachments.length > 0
      ? `${prompt.trim()}\n\nAttached files:\n${attachments.map((f) => `- ${f}`).join("\n")}`
      : prompt.trim();

    if (linkedIssue) {
      let issueBody: string | null = null;
      try {
        const full = await getGithubIssueByPath(projectDir, linkedIssue.number);
        issueBody = full.body ?? null;
      } catch {
        // Non-blocking: proceed without body
      }
      userPrompt = buildPromptWithIssueContext(
        userPrompt,
        linkedIssue,
        issueBody,
        resolveProvider(projectProviderKind).name,
      );
    }

    const fullPrompt = userPrompt;

    let resolvedModel = modelSelection.model;
    let resolvedContext = effectiveContext;
    if (launchFamily === "claude" && resolvedContext === "1m") {
      const target = resolvedModel ?? claudeCaps?.models[0]?.id ?? null;
      const supports1m = !!claudeCaps?.models
        .find((m) => m.id === target)
        ?.context_window_options.some((o) => o.value === "1m");
      if (target && supports1m) {
        resolvedModel = target;
      } else {
        resolvedContext = null;
      }
    }
    const resolvedSelection: ModelSelection = {
      model: resolvedModel,
      reasoning: effectiveReasoning,
      context: resolvedContext,
    };
    const launchSelection: ModelSelection | null = launchFamily
      ? resolvedSelection
      : null;
    if (launchFamily) {
      setLastModelSelection(launchFamily, modelSelection);
    }

    const gitRepo =
      isGitRepo ?? (await checkIsGitRepo(projectDir).catch(() => true));

    const displayName =
      workspaceName || prompt.slice(0, 40) || openExistingBranch || branchName || "New workspace";

    type Placed = {
      wsId: string;
      adopted: boolean;
      terminalTabId: string | null;
      needsTerminalTab: boolean;
    };
    const placeWorkspace = async (): Promise<Placed | null> => {
      if (!gitRepo) {
        const wsId = await createEmptyWorkspace(projectDir);
        return { wsId, adopted: false, terminalTabId: null, needsTerminalTab: true };
      }

      if (branchMode === "open_existing" && openExistingBranch) {
        const existingWsId = branchWorkspaceMap.get(openExistingBranch);
        if (existingWsId) {
          await activateWorkspaceInteraction(existingWsId);
          if (fullPrompt) {
            saveWorkspacePrompt(
              existingWsId,
              fullPrompt,
              false,
              "Workspace opened without sending this prompt. It is saved for later.",
            );
          } else {
            toast.info(
              linkedIssue
                ? `Issue #${linkedIssue.number} already has a workspace — switched to it.`
                : `"${openExistingBranch}" already has a workspace — switched to it.`,
            );
          }
          return null;
        }

        // A real orphan is a worktree on disk whose branch we want, that isn't the
        // main repo itself and isn't already owned by an existing Codemux workspace.
        // Both filters are required: the first excludes the primary repo (which appears
        // in `git worktree list --porcelain`), the second excludes worktrees we already
        // manage as a workspace.
        const orphan = worktrees.find(
          (wt) =>
            (wt.branch === openExistingBranch ||
              wt.branch === `refs/heads/${openExistingBranch}`) &&
            wt.path !== projectDir &&
            !existingWorktreePaths.has(wt.path),
        );

        if (orphan) {
          const wsId = await importWorktreeWorkspace(orphan.path, openExistingBranch, "empty");
          return { wsId, adopted: false, terminalTabId: null, needsTerminalTab: true };
        }
        if (attachesToRoot(openExistingBranch)) {
          const wsId = await createEmptyWorkspace(projectDir);
          return { wsId, adopted: false, terminalTabId: null, needsTerminalTab: true };
        }
        const created = await createWorktreeWorkspaceResult(
          projectDir,
          openExistingBranch,
          false,
          "single",
          null,
          null,
          null,
          null,
          null,
        );
        if (created.adopted && !fullPrompt) {
          toast.info(`"${openExistingBranch}" already has a live workspace — switched to it.`);
        }
        return {
          wsId: created.workspaceId,
          adopted: created.adopted,
          terminalTabId: created.initialTabId ?? null,
          needsTerminalTab: false,
        };
      }

      let resolvedBranch = branchName.trim();
      let isNewBranch = true;

      if (!resolvedBranch) {
        if (fullPrompt) {
          resolvedBranch = await generateBranchName(
            prompt,
            projectDir,
            utilitySelectionFromStores(),
          );
        } else {
          resolvedBranch = await generateRandomBranchName(projectDir);
        }
      } else {
        if (allBranches.includes(resolvedBranch)) {
          isNewBranch = false;
        }
      }

      const existingWsId = branchWorkspaceMap.get(resolvedBranch);
      if (existingWsId) {
        await activateWorkspaceInteraction(existingWsId);
        if (fullPrompt) {
          saveWorkspacePrompt(
            existingWsId,
            fullPrompt,
            false,
            "Workspace opened without sending this prompt. It is saved for later.",
          );
        } else {
          toast.info(
            linkedIssue
              ? `Issue #${linkedIssue.number} already has a workspace — switched to it.`
              : `"${resolvedBranch}" already has a workspace — switched to it.`,
          );
        }
        return null;
      }

      if (!isNewBranch && attachesToRoot(resolvedBranch)) {
        const wsId = await createEmptyWorkspace(projectDir);
        return { wsId, adopted: false, terminalTabId: null, needsTerminalTab: true };
      }

      const orphan = worktrees.find(
        (wt) =>
          (wt.branch === resolvedBranch ||
            wt.branch === `refs/heads/${resolvedBranch}`) &&
          wt.path !== projectDir &&
          !existingWorktreePaths.has(wt.path),
      );
      if (orphan) {
        const wsId = await importWorktreeWorkspace(
          orphan.path,
          resolvedBranch,
          "empty",
        );
        return { wsId, adopted: false, terminalTabId: null, needsTerminalTab: true };
      }

      const created = await createWorktreeWorkspaceResult(
        projectDir,
        resolvedBranch,
        isNewBranch,
        "single",
        isNewBranch ? baseBranch || null : null,
        null,
        null,
        null,
        null,
      );
      if (created.adopted && !fullPrompt) {
        toast.info(`"${resolvedBranch}" already has a live workspace — switched to it.`);
      }
      return {
        wsId: created.workspaceId,
        adopted: created.adopted,
        terminalTabId: created.initialTabId ?? null,
        needsTerminalTab: false,
      };
    };

    await runCreate(closeDialog, displayName, draft, async () => {
      const placed = await placeWorkspace();
      if (!placed) return null;
      const { wsId, adopted, terminalTabId, needsTerminalTab } = placed;

      if (!adopted) {
        if (workspaceName.trim()) {
          await applyTypedWorkspaceName(wsId, workspaceName);
        } else if (fullPrompt) {
          autoNameWorkspace(wsId, fullPrompt);
        }
      }

      let launchError: string | null = null;
      let partialLaunch: PartialPresetLaunchError | null = null;
      let confirmedTabId: string | null = null;
      let partialTab: ConfirmedPresetTabState | null = null;
      if (!adopted && (needsTerminalTab || selectedAgentId)) {
        try {
          const tabId = needsTerminalTab
            ? await createTab(wsId, "terminal")
            : terminalTabId;
          if (!tabId) throw new Error("Workspace creation did not return its terminal tab");
          if (selectedAgentId) {
            await applyPreset(
              wsId,
              selectedAgentId,
              "current_terminal",
              null,
              launchSelection,
              true,
              tabId,
            );
          }
        } catch (error) {
          if (error instanceof PartialPresetLaunchError) {
            partialLaunch = error;
            partialTab = await focusConfirmedPresetTab(wsId, error.confirmedTabIds);
            confirmedTabId = partialTab.tabId;
          } else {
            launchError = describeError(error);
          }
        }
      }

      const openConfirmedTab = confirmedTabId
        ? () => activateWorkspace(wsId).then(() => activateTab(wsId, confirmedTabId))
        : undefined;

      if (fullPrompt) {
        const commandDelivered =
          !launchError &&
          (!partialLaunch || partialLaunch.confirmedCommands > 0) &&
          !adopted &&
          !!selectedAgentId &&
          !!selectedAgent?.commands.some((command) => command.trim());
        saveWorkspacePrompt(
          wsId,
          fullPrompt,
          commandDelivered,
          partialLaunch
            ? partialPresetStatusMessage(selectedAgent?.name ?? "Agent", partialLaunch, partialTab ?? { tabId: null, openTabCount: null })
            : launchError
            ? `Workspace opened, but ${selectedAgent?.name ?? "the terminal"} could not be confirmed open. The prompt is saved in Drafts.`
            : commandDelivered
            ? `${selectedAgent?.name ?? "Agent"} launch command reached a terminal. Paste this task only when the agent's input is visible.`
            : "Workspace opened without sending this prompt. It is saved for later.",
          launchError || partialLaunch ? "warning" : "success",
          openConfirmedTab,
        );
      } else if (partialLaunch) {
        toast.warning(partialPresetStatusMessage(selectedAgent?.name ?? "Agent", partialLaunch, partialTab ?? { tabId: null, openTabCount: null }));
      } else if (launchError) {
        toast.error(`Workspace opened, but ${selectedAgent?.name ?? "the terminal"} could not be confirmed open: ${launchError}`);
      }

      dbAddRecentProject(projectDir, basename(projectDir)).catch(console.error);

      if (linkedIssue) {
        try {
          await linkWorkspaceIssue(wsId, linkedIssue.number);
        } catch (linkErr) {
          console.error("Failed to link issue:", linkErr);
          toast.warning("Workspace created but issue linking failed. You can re-link from the workspace.");
        }
      }

      return wsId;
    });
  };

  useEffect(() => {
    if (!issuePickerOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (issuePickerRef.current && !issuePickerRef.current.contains(e.target as Node)) {
        setIssuePickerOpen(false);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => document.removeEventListener("mousedown", handleMouseDown);
  }, [issuePickerOpen]);

  useEffect(() => {
    if (!prPickerOpen) return;
    const handleMouseDown = (e: MouseEvent) => {
      if (prPickerRef.current && !prPickerRef.current.contains(e.target as Node)) {
        setPrPickerOpen(false);
      }
    };
    document.addEventListener("mousedown", handleMouseDown);
    return () => document.removeEventListener("mousedown", handleMouseDown);
  }, [prPickerOpen]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      handleSubmit();
    }
  };

  const iconButtonClass =
    "inline-flex size-7 items-center justify-center rounded-sm text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground";

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent
        data-mobile-workspace-dialog
        showCloseButton={false}
        className={cn("sm:max-w-[640px] p-0 gap-0 overflow-visible", !mobile && "max-h-[min(80vh,640px)] !top-[calc(50%-min(35vh,300px))] !-translate-y-0")}
        onKeyDown={handleKeyDown}
      >
        <DialogDescription className="sr-only">
          Create a new workspace from a prompt
        </DialogDescription>

        <div className="mobile-workspace-dialog-heading"><strong>New workspace</strong><button type="button" onClick={() => onOpenChange(false)}>Cancel</button></div>
        <div className="flex h-10 items-center px-3.5 pt-1.5 in-[[data-mobile]]:sr-only">
          <DialogTitle className="text-body font-semibold">New workspace</DialogTitle>
        </div>

        <div className="relative">
          <Textarea
            ref={textareaRef}
            value={prompt}
            onChange={handleTextareaChange}
            onPaste={handlePasteImage}
            placeholder="What do you want to do?"
            aria-label="What do you want to do?"
            className="min-h-19 max-h-48 resize-none rounded-none border-0 bg-transparent px-3.5 pt-1.5 pb-2 text-body-lg shadow-none focus-visible:ring-0 dark:bg-transparent"
            rows={1}
          />

          {(attachments.length > 0 || linkedIssue) && (
            <div className="flex flex-wrap gap-1.5 px-3.5 pb-2.5">
              {linkedIssue && (
                <span
                  className="inline-flex h-6.5 items-center gap-1.5 rounded-sm border border-line-strong pr-px pl-1.5 text-label text-foreground"
                  title={`#${linkedIssue.number} ${linkedIssue.title}`}
                >
                  <CircleDot
                    aria-hidden
                    className={cn(
                      "size-3.5 shrink-0",
                      linkedIssue.state === "Open" ? "text-ok" : "text-subtle-foreground",
                    )}
                  />
                  <span className="font-mono text-caption tabular-nums text-muted-foreground">
                    #{linkedIssue.number}
                  </span>
                  <span className="max-w-[160px] truncate">{linkedIssue.title}</span>
                  <button
                    type="button"
                    aria-label={`Remove issue #${linkedIssue.number}`}
                    className="flex size-6 items-center justify-center rounded-[calc(var(--radius-sm)-1px)] text-subtle-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
                    onClick={() => {
                      setLinkedIssue(null);
                      if (branchAutoFilled) {
                        setBranchName("");
                        setBranchAutoFilled(false);
                      }
                    }}
                  >
                    <X className="size-3" />
                  </button>
                </span>
              )}
              {attachments.map((file) => (
                <WorkspaceAttachmentChip
                  key={file}
                  path={file}
                  onRemove={() =>
                    setAttachments((prev) => prev.filter((f) => f !== file))
                  }
                />
              ))}
            </div>
          )}

          {existingWorkspaceForBranch && (
            <div className="mx-3.5 mb-2.5 flex items-center justify-between gap-2 rounded-md bg-sel py-1 pr-1 pl-3 text-label text-muted-foreground">
              <span className="min-w-0 truncate">
                {linkedIssue
                  ? `Issue #${linkedIssue.number} already has a workspace.`
                  : `"${branchName.trim()}" already has a workspace.`}
              </span>
              <Button
                type="button"
                variant="outline"
                size="xs"
                onClick={() =>
                  handleOpenExistingWorkspace(existingWorkspaceForBranch)
                }
              >
                Open it
              </Button>
            </div>
          )}

          <div className="flex items-center justify-between gap-2 px-2 pb-2" data-mobile-workspace-controls>
            <div className="flex min-w-0 flex-wrap items-center gap-0.5">
              <DropdownMenu>
                <DropdownMenuTrigger asChild>
                  <button
                    type="button"
                    aria-label={`Agent: ${selectedAgent?.name ?? "Claude Code"}`}
                    className="inline-flex h-6.5 items-center gap-1.5 rounded-sm px-1.75 text-label text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
                  >
                    {selectedAgent ? (
                      <>
                        <PresetIcon icon={selectedAgent.icon} className="size-3.5" />
                        {selectedAgent.name}
                      </>
                    ) : (
                      <>
                        <PresetIcon icon="claude" className="size-3.5" />
                        Claude Code
                      </>
                    )}
                    <ChevronDown className="size-3 text-subtle-foreground" />
                  </button>
                </DropdownMenuTrigger>
                <DropdownMenuContent align="start" className="w-[200px]">
                  {presets.map((p) => (
                    <DropdownMenuItem
                      key={p.id}
                      onClick={() => {
                        setSelectedAgentId(p.id);
                        setLastSelectedAgentId(p.id);
                      }}
                    >
                      <PresetIcon icon={p.icon} className="size-3.5" />
                      <span className="flex-1">{p.name}</span>
                      {selectedAgentId === p.id && (
                        <Check className="size-3.5 text-foreground" />
                      )}
                    </DropdownMenuItem>
                  ))}
                </DropdownMenuContent>
              </DropdownMenu>

              {launchFamily && (
                <>
                  <LaunchModelPicker
                    providerKind={launchProviderKind}
                    models={launchModels}
                    loading={launchModelsLoading}
                    selectedModel={modelSelection.model}
                    onModelChange={(model) =>
                      setModelSelection((prev) =>
                        model === null
                          ? { model: null, reasoning: null, context: null }
                          : { ...prev, model },
                      )
                    }
                  />
                  <LaunchReasoningPicker
                    reasoningOptions={reasoningOptions}
                    selectedReasoning={effectiveReasoning}
                    defaultReasoning={launchCapsModel?.default_effort ?? null}
                    onReasoningChange={(reasoning) =>
                      setModelSelection((prev) => ({ ...prev, reasoning }))
                    }
                    contextOptions={launchContextOptions}
                    selectedContext={effectiveContext}
                    defaultContext={
                      launchCapsModel?.context_window_options.find(
                        (o) => o.is_default,
                      )?.value ?? null
                    }
                    onContextChange={(context) =>
                      setModelSelection((prev) => ({ ...prev, context }))
                    }
                  />
                </>
              )}
            </div>

            <div className="flex shrink-0 items-center gap-0.5">
              <Tooltip>
                <TooltipTrigger asChild>
                  <button
                    type="button"
                    aria-label="Attach files"
                    className={iconButtonClass}
                    onClick={async () => {
                      const files = await pickFiles("Attach files");
                      if (files.length > 0) {
                        setAttachments((prev) => {
                          const existing = new Set(prev);
                          return [...prev, ...files.filter((f) => !existing.has(f))];
                        });
                      }
                    }}
                  >
                    <Paperclip className="size-4" />
                  </button>
                </TooltipTrigger>
                <TooltipContent side="top">Attach files</TooltipContent>
              </Tooltip>

              {providerUsable && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="Link pull request"
                      className={iconButtonClass}
                      onClick={() => {
                        setIssuePickerOpen(false);
                        setPrPickerOpen(true);
                      }}
                    >
                      <GitPullRequest className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">Link pull request</TooltipContent>
                </Tooltip>
              )}

              {repoSupported && !linkedIssue && (
                <Tooltip>
                  <TooltipTrigger asChild>
                    <button
                      type="button"
                      aria-label="Link issue"
                      className={iconButtonClass}
                      onClick={() => {
                        setPrPickerOpen(false);
                        setIssuePickerOpen(true);
                      }}
                    >
                      <CircleDot className="size-4" />
                    </button>
                  </TooltipTrigger>
                  <TooltipContent side="top">Link issue</TooltipContent>
                </Tooltip>
              )}

              <Kbd className="pr-2 pl-1.5">Ctrl+Enter</Kbd>
              <Tooltip>
                <TooltipTrigger asChild>
                  <Button
                    type="button"
                    size="icon-sm"
                    aria-label="Create"
                    onClick={handleSubmit}
                    disabled={!canSubmit}
                  >
                    <ArrowUp className="size-4" />
                  </Button>
                </TooltipTrigger>
                <TooltipContent side="top">Create workspace</TooltipContent>
              </Tooltip>
            </div>
          </div>

          {issuePickerOpen && projectDir && (
            <div
              ref={issuePickerRef}
              className="absolute right-0 top-full mt-1 z-50 w-80 overflow-hidden rounded-lg bg-popover shadow-float animate-in fade-in-0 zoom-in-95 duration-150"
            >
              <IssuePickerPanel
                workspaceId={projectWorkspaceId ?? undefined}
                projectPath={projectDir}
                providerKind={projectProviderKind}
                open={issuePickerOpen}
                onSelect={handleIssueSelect}
                onClose={() => setIssuePickerOpen(false)}
              />
            </div>
          )}

          {prPickerOpen && projectDir && (
            <div
              ref={prPickerRef}
              className="absolute right-0 top-full mt-1 z-50 w-80 overflow-hidden rounded-lg bg-popover shadow-float animate-in fade-in-0 zoom-in-95 duration-150"
            >
              <PrPickerPanel
                projectPath={projectDir}
                providerKind={projectProviderKind}
                open={prPickerOpen}
                onSelect={handlePrSelect}
                onClose={() => setPrPickerOpen(false)}
              />
            </div>
          )}
        </div>

        <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,260px),1fr))] gap-x-6 gap-y-1.5 rounded-b-xl border-t border-line bg-background px-3.5 pt-3 pb-3.5">
          <div className="flex min-h-8.5 min-w-0 items-center gap-2.5">
            <span className={FIELD_LABEL_CLASS}>Project</span>
            <ProjectPicker
              value={projectDir || null}
              onChange={(path) => setProjectDir(path)}
            />
          </div>

          <div className="flex min-h-8.5 min-w-0 items-center gap-2.5">
            <span className={FIELD_LABEL_CLASS}>From</span>
            {isGitRepo === false ? (
              <span
                className="inline-flex min-w-0 items-center gap-1.5 text-label text-muted-foreground"
                title="This folder isn't a git repository, so no branch or worktree is created. The agent works in the folder directly."
              >
                <FolderOpen className="size-3.5 shrink-0" />
                <span className="truncate">Not a git repo · runs in the folder</span>
              </span>
            ) : (
              <BranchPicker
                baseBranch={openExistingBranch || baseBranch}
                branches={detailedBranches}
                worktrees={worktrees}
                branchWorkspaceMap={branchWorkspaceMap}
                prBranches={prBranches}
                currentBranch={currentBranch}
                defaultBranchName={detectedDefaultBranch}
                loading={branchesLoading}
                syncing={branchesSyncing}
                onSelectBase={(branch) => {
                  userPickedBaseRef.current = true;
                  setBaseBranch(branch);
                  setBranchMode("create_new");
                  setOpenExistingBranch(null);
                }}
                onOpenWorkspace={(wsId) => {
                  closeDialog();
                  activateWorkspaceInteraction(wsId).catch((err) => {
                    toast.error(`Couldn't open workspace: ${describeError(err)}`);
                  });
                }}
                onImportWorktree={(path, branch) => {
                  void runCreate(closeDialog, branch, snapshotDraft(), () =>
                    importWorktreeWorkspace(path, branch, "single"),
                  );
                }}
                onCreateOnCurrent={() => {
                  void runCreate(
                    closeDialog,
                    workspaceName || currentBranch || basename(projectDir),
                    snapshotDraft(),
                    async () => {
                      const wsId = await createWorkspace(projectDir);
                      await applyTypedWorkspaceName(wsId, workspaceName);
                      return wsId;
                    },
                  );
                }}
                onOpenExisting={handleOpenExisting}
                isOpenMode={branchMode === "open_existing"}
              />
            )}
          </div>

          <div className="col-span-full flex min-h-8.5 items-center gap-2.5">
            <label htmlFor={nameFieldId} className={FIELD_LABEL_CLASS}>Name</label>
            <Input
              id={nameFieldId}
              value={workspaceName}
              onChange={(e) => setWorkspaceName(e.target.value)}
              placeholder="Workspace name (optional)"
              className="min-w-0 flex-1"
            />
          </div>

          {isGitRepo === false ? null : (
            <div className="col-span-full flex min-h-8.5 items-start gap-2.5">
              <label htmlFor={branchFieldId} className={cn(FIELD_LABEL_CLASS, "pt-2")}>Branch</label>
              {branchMode === "create_new" ? (
                <div className="flex min-w-0 flex-1 flex-col gap-1">
                  <Input
                    id={branchFieldId}
                    value={branchName}
                    onChange={(e) => { setBranchName(e.target.value); setBranchAutoFilled(false); }}
                    placeholder="branch name"
                    title={branchName || undefined}
                    aria-invalid={branchError ? true : undefined}
                    aria-describedby={branchError ? "new-workspace-branch-error" : undefined}
                    className="font-mono text-label in-[[data-mobile]]:w-full!"
                  />
                  {branchError && (
                    <p id="new-workspace-branch-error" className="text-caption text-bad">
                      {branchError}
                    </p>
                  )}
                </div>
              ) : (
                <span
                  id={branchFieldId}
                  className="flex h-8 min-w-0 items-center truncate font-mono text-label text-muted-foreground"
                  title={openExistingBranch ?? undefined}
                >
                  on {openExistingBranch}
                </span>
              )}
            </div>
          )}
        </div>
      </DialogContent>
    </Dialog>
  );
}
