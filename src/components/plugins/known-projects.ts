import { useMemo } from "react";
import { projectDisplayName, useAppStore, useHomeDir } from "@/stores/app-store";
import type { ArchivedWorkspaceSnapshot, WorkspaceSnapshot } from "@/tauri/types";
import { pluginProjectIdOf } from "./workspace-context";

export interface PluginKnownProject {
  readonly id: string;
  readonly title: string;
  readonly root: string;
  readonly archivedOnly: boolean;
}

type ProjectFields = Pick<WorkspaceSnapshot, "project_uid" | "project_root" | "cwd">;

export function pluginKnownProjects(input: {
  readonly workspaces: ReadonlyArray<ProjectFields>;
  readonly archived: ReadonlyArray<Pick<ArchivedWorkspaceSnapshot, "project_uid" | "project_root" | "cwd">>;
  readonly homeDir: string | null;
}): ReadonlyArray<PluginKnownProject> {
  const byId = new Map<string, PluginKnownProject>();
  const add = (workspace: ProjectFields, archivedOnly: boolean) => {
    const id = pluginProjectIdOf(workspace);
    if (id === "" || byId.has(id)) return;
    const root = workspace.project_root || workspace.cwd;
    byId.set(id, { id, title: projectDisplayName(root, input.homeDir), root, archivedOnly });
  };
  for (const workspace of input.workspaces) add(workspace, false);
  for (const workspace of input.archived) add(workspace, true);
  return [...byId.values()].sort((a, b) => a.title.localeCompare(b.title) || a.root.localeCompare(b.root));
}

export function usePluginKnownProjects(): ReadonlyArray<PluginKnownProject> {
  const workspaces = useAppStore((state) => state.appState?.workspaces);
  const archived = useAppStore((state) => state.appState?.archived_workspaces);
  const homeDir = useHomeDir();
  return useMemo(
    () => pluginKnownProjects({ workspaces: workspaces ?? [], archived: archived ?? [], homeDir }),
    [workspaces, archived, homeDir],
  );
}
