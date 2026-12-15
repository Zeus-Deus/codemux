import { Kbd } from "@/components/ui/kbd";
import { useEffect, useMemo, useRef, useState } from "react";
import { X } from "lucide-react";

import {
  Dialog,
  DialogClose,
  DialogContent,
  DialogDescription,
  DialogTitle,
} from "@/components/ui/dialog";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { basename } from "@/lib/path";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { useAppStore } from "@/stores/app-store";
import { useUIStore } from "@/stores/ui-store";
import { renameWorkspace } from "@/tauri/commands";
import { Button } from "@/components/ui/button";
import { KeyHint } from "@/components/ui/key-hint";

export const WORKSPACE_NAME_MAX_LENGTH = 48;

type RenameStatus =
  | { kind: "empty" | "long" | "taken"; message: string }
  | { kind: "idle" | "ready"; message: string };

export function getWorkspaceRenameStatus({
  name,
  originalName,
  branch,
  takenNames,
}: {
  name: string;
  originalName: string;
  branch: string | null;
  takenNames: readonly string[];
}): RenameStatus {
  const value = name.trim();
  if (!value) return { kind: "empty", message: "Name can’t be empty" };
  if (value.length > WORKSPACE_NAME_MAX_LENGTH) {
    return {
      kind: "long",
      message: `Keep it under ${WORKSPACE_NAME_MAX_LENGTH} characters`,
    };
  }
  // Case-insensitive: two sibling rows called "Docs" and "docs" are the same
  // label to anyone scanning the sidebar. Normalization lives here so callers
  // can hand over raw titles.
  const folded = value.toLowerCase();
  if (takenNames.some((taken) => taken.trim().toLowerCase() === folded)) {
    return {
      kind: "taken",
      message: "Another workspace already uses this name",
    };
  }

  const branchMessage = branch
    ? `Branch stays ${branch}`
    : "Only the workspace label changes";
  if (value === originalName) {
    return { kind: "idle", message: branchMessage };
  }
  return {
    kind: "ready",
    message: branch ? `${branchMessage} — only the label changes` : branchMessage,
  };
}

/**
 * Mounted at the app root, so it must cost nothing while closed: the outer
 * component watches one id and never touches `appState` until a rename is
 * actually requested. The `key` also guarantees the body starts from scratch
 * for each target instead of carrying the previous name over.
 */
export function RenameWorkspaceDialog() {
  const workspaceId = useUIStore((s) => s.renameWorkspaceId);
  if (!workspaceId) return null;
  return <RenameWorkspaceDialogBody key={workspaceId} workspaceId={workspaceId} />;
}

function RenameWorkspaceDialogBody({ workspaceId }: { workspaceId: string }) {
  const mobile = useMobileLayout();
  const closeRenameWorkspace = useUIStore((s) => s.closeRenameWorkspace);
  const workspaces = useAppStore((s) => s.appState?.workspaces);
  const workspace = workspaces?.find(
    (candidate) => candidate.workspace_id === workspaceId,
  );
  const [name, setName] = useState(() => workspace?.title ?? "");
  const [touched, setTouched] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const fieldRef = useRef<HTMLDivElement>(null);

  // The workspace can be archived or closed from another surface while the
  // dialog is up. Drop the request too, or the id lingers as a phantom rung on
  // the Escape ladder that swallows a press and shows nothing.
  useEffect(() => {
    if (!workspace) closeRenameWorkspace();
  }, [workspace, closeRenameWorkspace]);

  // Only siblings in the same project can collide: identical names across two
  // unrelated projects read fine, each under its own project header.
  const projectKey = workspace ? (workspace.project_root ?? workspace.cwd) : null;
  const takenNames = useMemo(
    () =>
      workspaces
        ?.filter(
          (candidate) =>
            candidate.workspace_id !== workspaceId &&
            (candidate.project_root ?? candidate.cwd) === projectKey,
        )
        .map((candidate) => candidate.title) ?? [],
    [workspaces, workspaceId, projectKey],
  );

  if (!workspace) return null;

  const status = getWorkspaceRenameStatus({
    name,
    originalName: workspace.title,
    branch: workspace.git_branch,
    takenNames,
  });
  const isError =
    status.kind === "empty" || status.kind === "long" || status.kind === "taken";
  const showError = touched && isError;
  const trimmedName = name.trim();
  const isDirty = status.kind === "ready";
  const projectPath = workspace.project_root ?? workspace.cwd;
  const projectName = basename(projectPath) || projectPath;
  // Only the branch is code-like; the project name is a label.
  const contextLabel = workspace.git_branch ? (
    <>
      {projectName} · <span className="font-mono">{workspace.git_branch}</span>
    </>
  ) : (
    projectName
  );

  const rejectInvalid = () => {
    setTouched(true);
    const field = fieldRef.current;
    if (field) {
      field.style.animation = "none";
      void field.offsetWidth;
      field.style.animation = "rename-field-shake .22s ease";
    }
    window.requestAnimationFrame(() => inputRef.current?.focus());
  };

  const handleSubmit = async (event: React.FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    if (isError) {
      rejectInvalid();
      return;
    }
    if (!isDirty || submitting) return;

    setSubmitting(true);
    try {
      await renameWorkspace(workspace.workspace_id, trimmedName);
      closeRenameWorkspace();
      toast.success(`Renamed to ${trimmedName}`);
    } catch (error) {
      setSubmitting(false);
      toast.error("Rename failed", {
        description: error instanceof Error ? error.message : String(error),
      });
    }
  };

  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) closeRenameWorkspace();
      }}
    >
      <DialogContent
        data-rename-workspace
        showCloseButton={false}
        // Desktop Escape belongs to the app's close ladder. On mobile,
        // Radix handles browser Back as well as a physical Escape.
        onEscapeKeyDown={mobile ? undefined : (event) => event.preventDefault()}
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          inputRef.current?.focus();
          inputRef.current?.select();
        }}
        className="top-[46%] flex w-[436px] max-w-[calc(100vw-48px)] flex-col gap-0 overflow-hidden p-0 sm:max-w-[436px]"
      >
        <div className="flex items-start gap-2.5 pt-3.5 pr-2.5 pl-4">
          <span className="flex min-w-0 flex-1 flex-col gap-0.5 pt-0.5">
            <DialogTitle className="text-body leading-tight font-semibold">
              Rename workspace
            </DialogTitle>
            <DialogDescription
              className="truncate text-label leading-tight text-subtle-foreground"
            >
              {contextLabel}
            </DialogDescription>
          </span>
          <DialogClose asChild>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close rename workspace dialog"
              className="text-subtle-foreground"
            >
              <X className="size-3.5" />
            </Button>
          </DialogClose>
        </div>

        <form onSubmit={(event) => void handleSubmit(event)}>
          <div className="flex flex-col gap-1.5 px-4 pt-4 pb-3">
            <label htmlFor="rename-workspace-name" className="text-label text-muted-foreground">
              Workspace name
            </label>
            <div
              ref={fieldRef}
              className={cn(
                "flex h-8.5 items-center gap-2 rounded-md border bg-popover px-2.5 transition-[border-color,box-shadow] duration-100 focus-within:ring-[3px] focus-within:ring-inset",
                showError
                  ? "border-bad focus-within:ring-bad/20"
                  : "border-line-strong focus-within:border-ring focus-within:ring-ring/24",
              )}
            >
              <input
                ref={inputRef}
                id="rename-workspace-name"
                value={name}
                onChange={(event) => {
                  setName(event.target.value);
                  setTouched(true);
                }}
                aria-invalid={showError}
                aria-describedby="rename-workspace-hint"
                autoComplete="off"
                autoCorrect="off"
                autoCapitalize="none"
                enterKeyHint="done"
                spellCheck={false}
                placeholder="add-gpt5-benchmark-runs"
                className="h-6 min-w-0 flex-1 border-0 bg-transparent p-0 text-body-lg text-foreground outline-none placeholder:text-subtle-foreground"
              />
              {name.length > 0 && (
                <button
                  type="button"
                  aria-label="Clear workspace name"
                  onClick={() => {
                    setName("");
                    setTouched(true);
                    inputRef.current?.focus();
                  }}
                  className="flex size-5 shrink-0 items-center justify-center rounded-sm text-subtle-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground"
                >
                  <X className="size-3" />
                </button>
              )}
              <span
                className={cn(
                  "shrink-0 text-caption tabular-nums",
                  trimmedName.length > WORKSPACE_NAME_MAX_LENGTH
                    ? "text-bad"
                    : "text-subtle-foreground",
                )}
              >
                {trimmedName.length}/{WORKSPACE_NAME_MAX_LENGTH}
              </span>
            </div>
            <p
              id="rename-workspace-hint"
              className={cn(
                "min-h-4 text-label text-pretty",
                showError ? "text-bad" : "text-subtle-foreground",
              )}
            >
              {status.message}
            </p>
          </div>

          <div className="flex items-center gap-2 px-4 pb-4">
            <span className="min-w-0 flex-1">
              <KeyHint keys="esc" label="cancel" />
            </span>
            <DialogClose asChild>
              <Button type="button" variant="secondary">
                Cancel
              </Button>
            </DialogClose>
            <Button
              type="submit"
              disabled={submitting}
              aria-disabled={!isDirty || isError}
              className="aria-disabled:cursor-not-allowed aria-disabled:bg-line-strong aria-disabled:text-subtle-foreground aria-disabled:hover:bg-line-strong"
            >
              {submitting ? "Renaming…" : "Rename"}
              <Kbd aria-hidden className="text-current">↵</Kbd>
            </Button>
          </div>
        </form>
      </DialogContent>
    </Dialog>
  );
}
