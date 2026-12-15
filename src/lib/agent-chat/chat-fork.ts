import { resolveWorktreeBranchName } from "@/lib/agent-chat/materialize";
import { waitForWorkspaceCwd } from "@/lib/agent-chat/wait-for-workspace-cwd";
import { launchAgentChatPane } from "@/lib/agent-chat/launch-pane";
import type { ChatViewItem } from "@/lib/agent-chat/types";
import { activateWorkspaceInteraction } from "@/lib/perf/instrumented-activate";
import { toast } from "@/lib/toast";
import { useAppStore } from "@/stores/app-store";
import {
  agentChatForkCheck,
  agentChatForkThread,
  agentChatGetSession,
  createWorktreeWorkspaceResult,
} from "@/tauri/commands";
import type { AgentChatProviderKind, ChatForkDestination, WorkspaceSnapshot } from "@/tauri/types";

export type ForkTarget = "here" | "worktree";

export type ForkBefore = number | null;

export function chatForkSupported(
  provider: AgentChatProviderKind | null | undefined,
): boolean {
  return provider != null;
}

function startsTurn(item: ChatViewItem): item is Extract<ChatViewItem, { kind: "user_message" }> {
  return item.kind === "user_message" && !item.queued && !item.inflight;
}

export function computeForkPoints(
  items: readonly ChatViewItem[],
  provider: AgentChatProviderKind | null | undefined,
  busy: boolean,
): Map<string, ForkBefore> {
  const points = new Map<string, ForkBefore>();
  if (busy || !chatForkSupported(provider)) return points;
  const ordered = [...items].sort((a, b) => a.seq - b.seq || a.id.localeCompare(b.id));
  let lastReply: string | null = null;
  for (const item of ordered) {
    if (item.kind === "assistant_message" && !item.streaming && item.text) {
      lastReply = item.id;
      continue;
    }
    if (!startsTurn(item) || lastReply === null) continue;
    const row = item.source_event_id;
    if (row != null) points.set(lastReply, row);
    lastReply = null;
  }
  if (lastReply !== null) points.set(lastReply, null);
  return points;
}

async function createForkWorktree(
  workspace: WorkspaceSnapshot,
  title: string,
): Promise<string> {
  const projectPath = workspace.project_root ?? workspace.cwd;
  const branch = await resolveWorktreeBranchName(projectPath, "", title);
  const created = await createWorktreeWorkspaceResult(
    projectPath,
    branch,
    true,
    "empty",
    workspace.git_branch,
    null,
    null,
    null,
    null,
    undefined,
    false,
  );
  const cwd = created.cwd ?? (await waitForWorkspaceCwd(created.workspaceId));
  if (!cwd) throw new Error("The new worktree didn't finish setting up.");
  return created.workspaceId;
}

export function workspaceById(workspaceId: string | null | undefined): WorkspaceSnapshot | null {
  if (!workspaceId) return null;
  return (
    useAppStore
      .getState()
      .appState?.workspaces.find((workspace) => workspace.workspace_id === workspaceId) ?? null
  );
}

export function canForkIntoWorktree(workspace: WorkspaceSnapshot | null): boolean {
  return !!workspace && workspace.is_git !== false && !workspace.host_id;
}

export interface ForkChatInput {
  sourceThreadId: string;
  workspaceId: string;
  before: ForkBefore;
  target: ForkTarget;
  destination?: ChatForkDestination;
}

export async function forkChat(input: ForkChatInput): Promise<string | null> {
  let worktreeId: string | null = null;
  try {
    if (input.target === "worktree") {
      const workspace = workspaceById(input.workspaceId);
      if (!workspace || !canForkIntoWorktree(workspace)) {
        throw new Error("This chat's workspace can't get a new worktree.");
      }
      await agentChatForkCheck(input.sourceThreadId, input.before, input.destination);
      const source = await agentChatGetSession(input.sourceThreadId).catch(() => null);
      worktreeId = await createForkWorktree(workspace, source?.title ?? "fork");
    }
    const fork = await agentChatForkThread(input.sourceThreadId, input.before, worktreeId, input.destination);
    await launchAgentChatPane(
      fork.workspace_id,
      fork.provider,
      fork.cwd,
      worktreeId ? null : "new_tab",
      fork.thread_id,
    );
    if (fork.workspace_id !== input.workspaceId) await activateWorkspaceInteraction(fork.workspace_id);
    toast.success("Chat forked", { description: fork.title });
    return fork.thread_id;
  } catch (error) {
    toast.failure(
      worktreeId ? "Created the worktree, but couldn't fork the chat" : "Couldn't fork the chat",
      error,
    );
    return null;
  }
}
