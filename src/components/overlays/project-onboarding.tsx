import { useState, useEffect, useRef, useMemo, useCallback } from "react";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Textarea } from "@/components/ui/textarea";
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger,
} from "@/components/ui/collapsible";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ChevronDown, Check, X } from "lucide-react";
import { Kbd } from "@/components/ui/kbd";
import { basename } from "@/lib/path";
import { BranchPicker } from "./branch-picker";
import { useUIStore } from "@/stores/ui-store";
import {
  listBranchesDetailed,
  listWorktrees,
  getDefaultBranch,
  generateBranchName,
  generateRandomBranchName,
  createWorktreeWorkspaceResult,
  applyPreset,
  importWorktreeWorkspace,
  activateWorkspace,
  activateTab,
  closeWorkspace,
  detectPackageManager,
  setProjectScripts,
  dbAddRecentProject,
  getPresets,
} from "@/tauri/commands";
import type {
  WorktreeInfo,
  DetectedSetup,
  BranchDetail,
  TerminalPreset,
} from "@/tauri/types";
import { randomUUID } from "@/lib/uuid";
import { autoNameWorkspace } from "@/lib/agent-chat/materialize";
import { utilitySelectionFromStores } from "@/lib/utility-agent";
import { toast, errorMessage } from "@/lib/toast";
import { saveWorkspacePrompt } from "@/lib/workspace-prompt-handoff";
import { PartialPresetLaunchError } from "@/lib/partial-preset-launch";
import { focusConfirmedPresetTab, partialPresetStatusMessage, type ConfirmedPresetTabState } from "@/lib/confirmed-preset-tabs";
import { initialTerminalTabId } from "@/lib/terminal-preset-target";
import { PresetIcon } from "@/components/icons/preset-icon";

type Step = "workspace" | "setup";
type SetupMode = "checklist" | "custom";

interface Props {
  projectDir: string;
  tempWorkspaceId: string;
  onComplete: () => void;
  onCancel: () => void;
}

/** A field's visible label. */
const FIELD_LABEL_CLASS = "text-label font-normal text-muted-foreground";
/** A quiet inline text action. */
const TEXT_LINK_CLASS =
  "h-6 font-medium text-foreground underline decoration-line-strong underline-offset-3 transition-colors duration-100 hover:decoration-foreground";

export function ProjectOnboarding({ projectDir, tempWorkspaceId, onComplete, onCancel }: Props) {
  // ── Step state ──
  const [step, setStep] = useState<Step>("workspace");

  // ── Step 1 state ──
  const [task, setTask] = useState("");
  const [generatedBranch, setGeneratedBranch] = useState("");
  const [branchEdited, setBranchEdited] = useState(false);
  const [baseBranch, setBaseBranch] = useState("main");

  // ── Step 2 state ──
  const [setupMode, setSetupMode] = useState<SetupMode>("checklist");
  const [actions, setActions] = useState<(DetectedSetup & { checked: boolean })[]>([]);
  const [setupContent, setSetupContent] = useState("");
  const [teardownContent, setTeardownContent] = useState("");
  const [teardownOpen, setTeardownOpen] = useState(false);

  // ── Agent state ──
  const [agents, setAgents] = useState<TerminalPreset[]>([]);
  const [selectedAgentId, setSelectedAgentId] = useState<string | null>(null);
  const setLastSelectedAgentId = useUIStore((s) => s.setLastSelectedAgentId);
  const addPendingWorkspace = useUIStore((s) => s.addPendingWorkspace);
  const removePendingWorkspace = useUIStore((s) => s.removePendingWorkspace);
  const failPendingWorkspace = useUIStore((s) => s.failPendingWorkspace);

  // ── Data state ──
  const [detailedBranches, setDetailedBranches] = useState<BranchDetail[]>([]);
  const [branchesLoading, setBranchesLoading] = useState(true);
  const [worktrees, setWorktrees] = useState<WorktreeInfo[]>([]);
  const [isCreating, setIsCreating] = useState(false);
  const [showImportConfirm, setShowImportConfirm] = useState(false);
  const [importProgress, setImportProgress] = useState<{ current: number; total: number } | null>(null);
  const [error, setError] = useState<string | null>(null);
  // Which way the last step change went, so the entering step slides in
  // from the side the user is moving toward.
  const [stepDirection, setStepDirection] = useState<"forward" | "back">("forward");

  const taskInputRef = useRef<HTMLInputElement>(null);
  const setupStepRef = useRef<HTMLDivElement>(null);
  const branchGenTimeout = useRef<ReturnType<typeof setTimeout> | null>(null);
  // Workspace a previous Create attempt already made. If opening it failed,
  // a retry only reopens it: creating again would hit "branch already exists".
  const [createdWorkspaceId, setCreatedWorkspaceId] = useState<string | null>(null);
  // The created workspace landing in the app store usually auto-dismisses
  // this wizard (WorkspaceMain) before a failed open is reported, so late
  // failures must not rely on inline state alone.
  const mounted = useRef(true);

  // ── External worktrees (not the main repo, not bare, not detached) ──
  const externalWorktrees = useMemo(
    () =>
      worktrees.filter(
        (wt) =>
          wt.path !== projectDir &&
          !wt.is_bare &&
          wt.branch !== null &&
          wt.branch !== undefined,
      ),
    [worktrees, projectDir],
  );

  // ── Load data on mount ──
  useEffect(() => {
    let cancelled = false;
    setBranchesLoading(true);

    Promise.all([
      listBranchesDetailed(projectDir).catch(() => []),
      listWorktrees(projectDir).catch(() => []),
      getDefaultBranch(projectDir).catch(() => "main"),
      detectPackageManager(projectDir).catch(() => []),
      getPresets().catch(() => ({ presets: [], bar_visible: false, default_preset_id: null })),
    ]).then(([detailed, wt, defBranch, detected, presetSnap]) => {
      if (cancelled) return;
      setDetailedBranches(detailed);
      setBranchesLoading(false);
      setWorktrees(wt);
      setBaseBranch(defBranch);
      setActions(detected.map((d) => ({ ...d, checked: d.enabled })));
      // Same agent list as NewWorkspaceDialog: pinned CLI presets only.
      const cliAgents = presetSnap.presets.filter((p) => p.pinned && p.kind === "cli");
      // Read once rather than subscribing: picking an agent below updates
      // the store, and that must not re-run this whole mount load.
      const last = useUIStore.getState().lastSelectedAgentId;
      setAgents(cliAgents);
      setSelectedAgentId(
        cliAgents.find((p) => p.id === last)?.id ??
          cliAgents.find((p) => p.id === "builtin-claude")?.id ??
          cliAgents[0]?.id ??
          null,
      );
    });

    return () => {
      cancelled = true;
    };
  }, [projectDir]);

  // ── Focus handoff on step change ──
  // The control that moved the user (Continue / Back) unmounts with its
  // step, so focus would otherwise fall to <body>.
  useEffect(() => {
    const timer = setTimeout(() => {
      if (step === "workspace") {
        taskInputRef.current?.focus();
      } else {
        setupStepRef.current
          ?.querySelector<HTMLElement>("button, textarea")
          ?.focus();
      }
    }, 100);
    return () => clearTimeout(timer);
  }, [step]);

  const selectedAgent = useMemo(
    () => agents.find((p) => p.id === selectedAgentId) ?? null,
    [agents, selectedAgentId],
  );

  // ── Clear debounce timer on unmount to avoid post-unmount setState ──
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      if (branchGenTimeout.current) clearTimeout(branchGenTimeout.current);
    };
  }, []);

  // ── Skip onboarding — dismiss wizard, leave temp workspace intact ──
  const handleSkip = () => {
    if (branchGenTimeout.current) clearTimeout(branchGenTimeout.current);
    onCancel();
  };

  // ── Debounced branch name generation (only when not manually edited) ──
  const handleTaskChange = (value: string) => {
    setTask(value);
    if (branchEdited) return;
    if (branchGenTimeout.current) clearTimeout(branchGenTimeout.current);
    if (!value.trim()) {
      setGeneratedBranch("");
      return;
    }
    branchGenTimeout.current = setTimeout(async () => {
      try {
        const name = await generateBranchName(
          value,
          projectDir,
          utilitySelectionFromStores(),
        );
        setGeneratedBranch(name);
      } catch {
        setGeneratedBranch("");
      }
    }, 500);
  };

  // ── Manual branch name edit ──
  const handleBranchChange = (value: string) => {
    setBranchEdited(true);
    setGeneratedBranch(value);
  };

  // ── Step 1 → Step 2 ──
  const handleContinue = () => {
    if (!task.trim()) return;
    setStepDirection("forward");
    setStep("setup");
  };

  const handleBack = () => {
    setStepDirection("back");
    setStep("workspace");
  };

  // ── Toggle action in checklist ──
  const toggleAction = (id: string) => {
    setActions((prev) =>
      prev.map((a) => (a.id === id ? { ...a, checked: !a.checked } : a)),
    );
  };

  // ── Switch to custom mode, pre-fill with checked commands ──
  const switchToCustom = () => {
    const checked = actions.filter((a) => a.checked).map((a) => a.command);
    setSetupContent(checked.join("\n"));
    setSetupMode("custom");
  };

  // ── Collect final setup commands ──
  const collectSetupCommands = (): string[] => {
    if (setupMode === "checklist") {
      return actions.filter((a) => a.checked).map((a) => a.command);
    }
    return setupContent
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  };

  const collectTeardownCommands = (): string[] => {
    return teardownContent
      .split("\n")
      .map((l) => l.trim())
      .filter(Boolean);
  };

  // Retire the temporary root workspace only once the real one is open.
  // Closing it first unmounts this wizard, so a failed create used to drop
  // the user on the empty state with no error and no project.
  const finishCreate = useCallback(
    async (workspaceId: string) => {
      await activateWorkspace(workspaceId);
      await closeWorkspace(tempWorkspaceId, false).catch(() => {});
      onComplete();
    },
    [tempWorkspaceId, onComplete],
  );

  // ── Create workspace ──
  const handleCreateWorkspace = useCallback(
    async (saveScripts: boolean) => {
      if (isCreating || importProgress !== null) return;
      setIsCreating(true);
      setError(null);

      const tempId = randomUUID();
      const displayName = task.slice(0, 40) || "New workspace";

      addPendingWorkspace({
        id: tempId,
        name: displayName,
        projectPath: projectDir,
        status: "creating",
      });

      let createdId = createdWorkspaceId;
      try {
        if (createdId) {
          removePendingWorkspace(tempId);
          await finishCreate(createdId);
          return;
        }

        // Save scripts if requested
        if (saveScripts) {
          const setup = collectSetupCommands();
          const teardown = collectTeardownCommands();
          if (setup.length > 0 || teardown.length > 0) {
            await setProjectScripts(projectDir, {
              setup,
              teardown,
              run: null,
              worktree_includes: [],
            });
          }
        }

        // Generate branch name if not already generated
        let branch = generatedBranch;
        if (!branch) {
          branch = task.trim()
            ? await generateBranchName(task, projectDir, utilitySelectionFromStores())
            : await generateRandomBranchName(projectDir);
        }

        // The task is kept locally for manual entry after the terminal opens.
        const prompt = task.trim();
        const created = await createWorktreeWorkspaceResult(
          projectDir,
          branch,
          true, // new branch
          "single",
          baseBranch || null,
          null,
          null,
        );
        let launchError: string | null = null;
        let partialLaunch: PartialPresetLaunchError | null = null;
        let confirmedTabId: string | null = null;
        let partialTab: ConfirmedPresetTabState | null = null;
        if (!created.adopted && selectedAgentId) {
          try {
            const tabId = initialTerminalTabId(created);
            await applyPreset(created.workspaceId, selectedAgentId, "current_terminal", null, null, true, tabId);
          } catch (error) {
            if (error instanceof PartialPresetLaunchError) {
              partialLaunch = error;
              partialTab = await focusConfirmedPresetTab(created.workspaceId, error.confirmedTabIds);
              confirmedTabId = partialTab.tabId;
            } else {
              launchError = errorMessage(error);
            }
          }
        }
        const openConfirmedTab = confirmedTabId
          ? () => activateWorkspace(created.workspaceId).then(() => activateTab(created.workspaceId, confirmedTabId))
          : undefined;
        if (prompt) {
          const commandDelivered =
            !launchError &&
            (!partialLaunch || partialLaunch.confirmedCommands > 0) &&
            !created.adopted &&
            !!selectedAgent?.commands.some((command) => command.trim());
          saveWorkspacePrompt(
            created.workspaceId,
            prompt,
            commandDelivered,
            partialLaunch
              ? partialPresetStatusMessage(selectedAgent?.name ?? "Agent", partialLaunch, partialTab ?? { tabId: null, openTabCount: null })
              : launchError
              ? `Workspace opened, but ${selectedAgent?.name ?? "Agent"} could not be confirmed open. The task is saved in Drafts.`
              : commandDelivered
              ? `${selectedAgent?.name ?? "Agent"} launch command reached a terminal. Paste this task only when the agent's input is visible.`
              : "Workspace opened without sending this task. It is saved for later.",
            launchError || partialLaunch ? "warning" : "success",
            openConfirmedTab,
          );
        } else if (partialLaunch) {
          toast.warning(partialPresetStatusMessage(selectedAgent?.name ?? "Agent", partialLaunch, partialTab ?? { tabId: null, openTabCount: null }));
        } else if (launchError) {
          toast.error(`Workspace opened, but ${selectedAgent?.name ?? "Agent"} could not be confirmed open: ${launchError}`);
        }
        // Title the new workspace from the task, separately from its branch.
        if (!created.adopted && task.trim()) {
          autoNameWorkspace(created.workspaceId, task);
        }

        const pName = basename(projectDir);
        dbAddRecentProject(projectDir, pName).catch(console.error);

        removePendingWorkspace(tempId);
        createdId = created.workspaceId;
        setCreatedWorkspaceId(createdId);
        await finishCreate(createdId);
      } catch (err) {
        if (createdId) {
          removePendingWorkspace(tempId);
          const message = `The workspace was created but couldn't be opened: ${String(err)}`;
          if (mounted.current) setError(message);
          else toast.failure("The workspace was created but couldn't be opened", err);
        } else {
          failPendingWorkspace(tempId, errorMessage(err));
          setTimeout(() => removePendingWorkspace(tempId), 5000);
          setError(`Couldn't create the workspace: ${String(err)}`);
        }
        setIsCreating(false);
      }
    },
    [
      isCreating,
      importProgress,
      createdWorkspaceId,
      finishCreate,
      task,
      generatedBranch,
      baseBranch,
      selectedAgentId,
      selectedAgent,
      projectDir,
      setupMode,
      actions,
      setupContent,
      teardownContent,
      addPendingWorkspace,
      removePendingWorkspace,
      failPendingWorkspace,
    ],
  );

  // ── Import all external worktrees ──
  const handleImportAll = async () => {
    setShowImportConfirm(false);
    if (isCreating || importProgress !== null) return;
    setError(null);
    const targets = externalWorktrees.flatMap((wt) =>
      wt.branch
        ? [{ path: wt.path, branch: wt.branch.replace(/^refs\/heads\//, "") }]
        : [],
    );
    const imported: string[] = [];
    const failed: { branch: string; error: string }[] = [];
    for (const [index, wt] of targets.entries()) {
      setImportProgress({ current: index + 1, total: targets.length });
      try {
        imported.push(await importWorktreeWorkspace(wt.path, wt.branch, "single"));
      } catch (err) {
        console.error("Failed to import worktree:", wt.path, err);
        failed.push({ branch: wt.branch, error: String(err) });
      }
    }
    setImportProgress(null);

    // Nothing imported: keep the temporary workspace (and this wizard) so
    // the project stays open and the user can see what went wrong.
    if (imported.length === 0) {
      setError(
        failed.length > 0
          ? `Couldn't import any worktrees: ${failed[0].error}`
          : "No worktrees to import.",
      );
      return;
    }

    if (failed.length > 0) {
      toast.warning(`${imported.length} imported, ${failed.length} failed`, {
        description: `Not imported: ${failed.map((f) => f.branch).join(", ")}`,
      });
    }
    // The wizard is usually gone by now (the imports dismiss it), so a
    // failed open is reported as a toast rather than inline.
    await activateWorkspace(imported[imported.length - 1]).catch((err) => {
      toast.failure("Imported, but couldn't open the workspace", err);
    });
    await closeWorkspace(tempWorkspaceId, false).catch(() => {});
    const pName = basename(projectDir);
    dbAddRecentProject(projectDir, pName).catch(console.error);
    onComplete();
  };

  // ── Key handling ──
  // Bound to the Step 1 text inputs only: on the step wrapper it also caught
  // Enter from the agent menu and branch picker, which bubble through React
  // portals, and advanced the step instead of picking the item.
  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.key === "Enter" && !e.shiftKey) {
      e.preventDefault();
      handleContinue();
    }
  };

  const projectName = basename(projectDir) || "project";
  const stepIndex = step === "workspace" ? 0 : 1;
  // motion-safe: reduced-motion users get the instant swap.
  const stepEnterClass = cn(
    "motion-safe:animate-in motion-safe:fade-in-0 motion-safe:duration-150",
    stepDirection === "forward"
      ? "motion-safe:slide-in-from-right-2"
      : "motion-safe:slide-in-from-left-2",
  );
  // Create and Import all each retire the temporary workspace and finish
  // the wizard, so only one of them may run at a time.
  const busy = isCreating || importProgress !== null;
  // After a create whose open failed, the button only reopens that
  // workspace: task, agent and branch edits no longer apply to it.
  const createLabel = createdWorkspaceId
    ? "Open workspace"
    : selectedAgent
      ? `Create & start ${selectedAgent.name}`
      : "Create workspace";

  const errorAlert = error && (
    <div
      role="alert"
      className="flex items-start gap-2 rounded-md bg-bad-soft py-2 pr-2 pl-3"
    >
      <span className="flex-1 break-words text-body-sm text-bad">{error}</span>
      <button
        type="button"
        onClick={() => setError(null)}
        aria-label="Dismiss error"
        className="shrink-0 rounded-sm p-0.5 text-bad transition-colors duration-100 hover:bg-bad-soft"
      >
        <X className="size-3.5" />
      </button>
    </div>
  );

  return (
    <div className="relative flex h-full flex-1 flex-col overflow-hidden bg-background">
      <header className="flex h-12 shrink-0 items-center gap-2.5 pr-2.5 pl-6">
        <span className="min-w-0 truncate text-body-sm text-subtle-foreground">{projectName}</span>
        <span className="flex-1" />
        <Button
          variant="secondary"
          onClick={handleSkip}
          aria-label="Skip onboarding"
        >
          Skip
          <Kbd>Esc</Kbd>
        </Button>
      </header>

      <div className="flex flex-1 overflow-y-auto">
        <div className="flex flex-1 flex-col justify-center px-6 pt-2 pb-12">
          <div className="mx-auto flex w-full max-w-[600px] flex-col gap-7">
            <div className="flex flex-col gap-2">
              <div className="flex flex-col gap-1">
                <span className="text-caption text-subtle-foreground" data-testid="onboarding-step">
                  Step {stepIndex + 1} of 2
                </span>
                <h1 className="text-title font-semibold tracking-tight text-foreground">
                  {step === "workspace" && "Create your first workspace"}
                  {step === "setup" && "Setup script"}
                </h1>
              </div>
              <p className="text-body text-pretty text-muted-foreground">
                {step === "workspace" &&
                  "Workspaces are isolated task environments backed by git worktrees."}
                {step === "setup" &&
                  "These commands run automatically when a workspace is created."}
              </p>
            </div>

            {/* Worktrees already on disk can come in as workspaces. */}
            {externalWorktrees.length > 0 && (
              <div className="flex items-center gap-3.5">
                <div className="flex min-w-0 flex-1 flex-col gap-0.5">
                  <span className="text-body-sm font-semibold text-foreground">
                    {externalWorktrees.length} existing worktree
                    {externalWorktrees.length !== 1 ? "s" : ""} found
                  </span>
                  <span className="flex flex-wrap gap-x-3.5 gap-y-0.5 font-mono text-caption text-subtle-foreground">
                    {externalWorktrees.slice(0, 5).map((wt) => (
                      <span key={wt.path} className="max-w-[180px] truncate">
                        {wt.branch?.replace(/^refs\/heads\//, "") ?? ""}
                      </span>
                    ))}
                    {externalWorktrees.length > 5 && (
                      <span className="font-sans">+{externalWorktrees.length - 5} more</span>
                    )}
                  </span>
                </div>
                <Button
                  variant="outline"
                  className="shrink-0 tabular-nums"
                  onClick={() => setShowImportConfirm(true)}
                  disabled={busy}
                >
                  {importProgress
                    ? `Importing ${importProgress.current} / ${importProgress.total}…`
                    : "Import all"}
                </Button>
              </div>
            )}

            {/* ── Step 1: Workspace ── */}
            {step === "workspace" && (
              <div
                key="workspace"
                className={cn("flex flex-col gap-7", stepEnterClass)}
              >
                <div className="flex flex-col gap-3.5">
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="onboarding-task" className={FIELD_LABEL_CLASS}>Task</Label>
                    <Input
                      ref={taskInputRef}
                      id="onboarding-task"
                      value={task}
                      onChange={(e) => handleTaskChange(e.target.value)}
                      onKeyDown={handleKeyDown}
                      placeholder="e.g. Add dark mode, Fix checkout bug"
                    />
                  </div>

                  {/* Branch name — editable, with the base branch picker */}
                  <div className="flex flex-col gap-1.5">
                    <Label htmlFor="onboarding-branch" className={FIELD_LABEL_CLASS}>Branch</Label>
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
                      <Input
                        id="onboarding-branch"
                        value={generatedBranch}
                        onChange={(e) => handleBranchChange(e.target.value)}
                        onKeyDown={handleKeyDown}
                        placeholder="branch-name"
                        className="min-w-0 flex-[1_1_240px] font-mono text-label"
                      />
                      <span className="text-label text-subtle-foreground">from</span>
                      <BranchPicker
                        baseBranch={baseBranch}
                        branches={detailedBranches}
                        loading={branchesLoading}
                        onSelectBase={setBaseBranch}
                      />
                    </div>
                  </div>
                </div>

                {errorAlert}

                {/* Agent that starts on the task, then Continue */}
                <div className="flex flex-wrap items-center gap-x-2.5 gap-y-2">
                  {agents.length > 0 && (
                    <>
                      <span className={FIELD_LABEL_CLASS}>Agent</span>
                      <DropdownMenu>
                        <DropdownMenuTrigger asChild>
                          <button
                            type="button"
                            aria-label={`Agent: ${selectedAgent?.name ?? "none"}`}
                            className="inline-flex h-6.5 items-center gap-1.5 rounded-sm bg-popover px-1.75 text-label text-foreground transition-colors duration-100 hover:bg-sel"
                          >
                            {selectedAgent && (
                              <PresetIcon icon={selectedAgent.icon} className="size-3.5" />
                            )}
                            {selectedAgent?.name ?? "Choose agent"}
                            <ChevronDown className="size-3 text-subtle-foreground" />
                          </button>
                        </DropdownMenuTrigger>
                        <DropdownMenuContent align="start" className="w-[200px]">
                          {agents.map((p) => (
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
                    </>
                  )}
                  <span className="flex-1" />
                  <Kbd>Enter</Kbd>
                  <Button onClick={handleContinue} disabled={!task.trim()}>
                    Continue
                  </Button>
                </div>
              </div>
            )}

            {/* ── Step 2: Setup ── */}
            {step === "setup" && (
              <div
                key="setup"
                ref={setupStepRef}
                className={cn("flex flex-col gap-7", stepEnterClass)}
              >
                <div className="flex flex-col gap-2">
                {/* Mode A: Checklist */}
                {setupMode === "checklist" && actions.length > 0 && (
                  <div
                    role="group"
                    aria-label="Detected setup commands"
                    className="-mx-2 flex flex-col gap-0.5"
                  >
                    {actions.map((action) => (
                      <button
                        key={action.id}
                        type="button"
                        role="checkbox"
                        aria-checked={action.checked}
                        onClick={() => toggleAction(action.id)}
                        className="flex min-h-11 w-full cursor-pointer items-center gap-3 rounded-control px-2 text-left transition-colors duration-100 hover:bg-sel"
                      >
                        <span
                          aria-hidden
                          className={cn(
                            "flex size-4 shrink-0 items-center justify-center rounded-[calc(var(--radius-sm)-2px)] border transition-colors duration-100",
                            action.checked
                              ? "border-foreground bg-foreground text-background"
                              : "border-line-strong",
                          )}
                        >
                          {action.checked && <Check className="size-3" />}
                        </span>
                        <span className="flex min-w-0 flex-col">
                          <span className="text-body-sm text-foreground">
                            {action.label}
                          </span>
                          <span className="truncate font-mono text-caption text-subtle-foreground">
                            {action.command}
                          </span>
                        </span>
                      </button>
                    ))}
                  </div>
                )}

                {/* Mode B: No detection */}
                {setupMode === "checklist" && actions.length === 0 && (
                  <div className="flex flex-wrap items-center gap-x-3 gap-y-2">
                    <p className="min-w-0 flex-1 text-body-sm text-muted-foreground">
                      We couldn't detect a package manager or environment config.
                    </p>
                    <Button
                      variant="outline"
                      size="sm"
                      onClick={() => setSetupMode("custom")}
                    >
                      Add commands
                    </Button>
                    <Button
                      variant="secondary"
                      size="sm"
                      onClick={() => handleCreateWorkspace(false)}
                      disabled={busy}
                    >
                      Skip
                    </Button>
                  </div>
                )}

                {/* Mode C: Custom commands */}
                {setupMode === "custom" && (
                  <div className="flex flex-col gap-2">
                    <Textarea
                      value={setupContent}
                      onChange={(e) => setSetupContent(e.target.value)}
                      placeholder="Add setup commands, one per line..."
                      aria-label="Setup commands"
                      className="h-full min-h-[220px] resize-none overflow-x-auto whitespace-pre font-mono text-label"
                    />
                    <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-label text-subtle-foreground">
                      <span>Variables</span>
                      <span className="font-mono text-caption text-muted-foreground">$CODEMUX_ROOT_PATH</span>
                      <span className="font-mono text-caption text-muted-foreground">$CODEMUX_WORKSPACE_PATH</span>
                    </div>
                  </div>
                )}

                {/* Teardown commands */}
                <Collapsible
                  open={teardownOpen}
                  onOpenChange={setTeardownOpen}
                >
                  <div className={cn("flex flex-wrap items-center gap-x-5 gap-y-0.5 text-label", setupMode === "checklist" && actions.length > 0 && "pl-7")}>
                    {setupMode === "checklist" && actions.length > 0 && (
                      <button
                        type="button"
                        onClick={switchToCustom}
                        className={TEXT_LINK_CLASS}
                      >
                        Customize commands
                      </button>
                    )}
                    {setupMode === "custom" && actions.length > 0 && (
                      <button
                        type="button"
                        onClick={() => setSetupMode("checklist")}
                        className={TEXT_LINK_CLASS}
                      >
                        Back to checklist
                      </button>
                    )}
                    <CollapsibleTrigger className="flex h-6 items-center gap-1.5 text-muted-foreground transition-colors duration-100 hover:text-foreground">
                      <ChevronDown
                        className={cn(
                          "size-3 transition-transform duration-150",
                          !teardownOpen && "-rotate-90",
                        )}
                      />
                      Teardown commands (optional)
                    </CollapsibleTrigger>
                  </div>
                  <CollapsibleContent className="pt-2">
                    <Textarea
                      value={teardownContent}
                      onChange={(e) => setTeardownContent(e.target.value)}
                      placeholder="docker compose down"
                      aria-label="Teardown commands"
                      className="min-h-20 font-mono text-label"
                    />
                  </CollapsibleContent>
                </Collapsible>
                </div>

                {errorAlert}

                {/* Buttons */}
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="secondary"
                    onClick={handleBack}
                    disabled={busy}
                    className="-ml-3"
                  >
                    Back
                  </Button>
                  <span className="flex-1" />
                  <Button
                    variant="outline"
                    onClick={() => handleCreateWorkspace(false)}
                    disabled={busy}
                  >
                    Skip for now
                  </Button>
                  <Button
                    onClick={() => handleCreateWorkspace(true)}
                    disabled={busy}
                  >
                    {isCreating ? "Creating…" : createLabel}
                  </Button>
                </div>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ── Import confirmation dialog ── */}
      <AlertDialog open={showImportConfirm} onOpenChange={setShowImportConfirm}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Import all worktrees</AlertDialogTitle>
            <AlertDialogDescription>
              This will import {externalWorktrees.length} existing worktree
              {externalWorktrees.length !== 1 ? "s" : ""} into {projectName} as
              workspaces. Each worktree on disk will be tracked and appear in
              your sidebar. No files will be modified.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Cancel</AlertDialogCancel>
            <AlertDialogAction onClick={handleImportAll}>
              Import all
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>
    </div>
  );
}
