import { useCallback } from "react";
import {
  dbAddRecentProject,
  gitCloneRepo,
  createEmptyRepo,
  createEmptyWorkspace,
  activateWorkspace,
  listDirectory,
} from "@/tauri/commands";
import { pickFolder } from "@/lib/file-dialog";
import { toast } from "@/lib/toast";
import { useAppStore } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useDraftComposerFocusStore } from "@/stores/draft-composer-focus-store";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useUIStore, type AddProjectTab } from "@/stores/ui-store";
import { basename } from "@/lib/path";

function shouldSkipOnboarding(): boolean {
  if (useUIStore.getState().hasSeenOnboarding) return true;
  const flags = useFeatureFlags.getState();
  return flags.enableAgentChat && flags.enableLazyWorkspaceCreation;
}

interface OpenProjectResult {
  success: boolean;
  path?: string;
  name?: string;
}

export async function openProjectFlow(): Promise<OpenProjectResult> {
  const folder = await pickFolder("Open project");
  if (!folder) return { success: false };
  return openProjectAtPath(folder);
}

async function addProjectWorkspace(
  folder: string,
  beforeActivate?: (workspaceId: string) => void,
): Promise<void> {
  await dbAddRecentProject(folder, basename(folder));

  const hasWorkspaces = (useAppStore.getState().appState?.workspaces.length ?? 0) > 0;
  const wsId = await createEmptyWorkspace(folder);
  beforeActivate?.(wsId);
  await activateWorkspace(wsId);
  if (!hasWorkspaces && !shouldSkipOnboarding()) {
    useUIStore.getState().setOnboardingProjectDir(folder);
  }
}

export async function openProjectAtPath(
  folder: string,
): Promise<OpenProjectResult> {
  await addProjectWorkspace(folder);
  return { success: true, path: folder, name: basename(folder) };
}

export async function openDroppedFolder(path: string): Promise<boolean> {
  try {
    await listDirectory(path);
  } catch {
    toast.error(`${basename(path)} is not a folder. Drop a project folder to open it.`);
    return false;
  }
  try {
    await openProjectAtPath(path);
    return true;
  } catch (err) {
    toast.error(`Couldn't open ${basename(path)}: ${err instanceof Error ? err.message : String(err)}`);
    return false;
  }
}

export async function cloneProjectFlow(url: string, targetDir: string) {
  const clonedPath = await gitCloneRepo(url, targetDir);
  await addProjectWorkspace(clonedPath);
  return { path: clonedPath, name: basename(clonedPath) };
}

export async function createProjectFlow(
  location: string,
  name: string,
  firstMessage?: string,
) {
  const projectPath = await createEmptyRepo(location, name);
  await addProjectWorkspace(projectPath, firstMessage
    ? (workspaceId) => prefillFirstChat(workspaceId, firstMessage)
    : undefined);
  return { path: projectPath, name: basename(projectPath) };
}

function prefillFirstChat(workspaceId: string, text: string): void {
  const drafts = useChatDraftStore.getState();
  const draft = drafts.getOrCreateHomeDraft();
  drafts.updateDraftTarget(draft.draftId, { kind: "existing_workspace", workspaceId });
  drafts.updateDraftConfig(draft.draftId, { checkoutMode: "current" });
  drafts.updateDraftInput(draft.draftId, text);
  drafts.setActiveDraft(draft.draftId);
  useDraftComposerFocusStore.getState().requestFocus(draft.draftId);
}

export function pointHomeDraftAt(projectPath: string): void {
  const drafts = useChatDraftStore.getState();
  const draft = drafts.activeDraftId ? drafts.draftsById[drafts.activeDraftId] : null;
  if (!draft || draft.target.kind !== "home") return;
  drafts.updateDraftTarget(draft.draftId, { kind: "project", projectPath });
}

export function useProjectActions() {
  const setAddProjectSheet = useUIStore((s) => s.setAddProjectSheet);

  const openProject = useCallback(() => openProjectFlow(), []);

  const openAddProject = useCallback(
    (tab: AddProjectTab) => setAddProjectSheet(tab),
    [setAddProjectSheet],
  );

  return { openProject, openAddProject, cloneProject: cloneProjectFlow };
}
