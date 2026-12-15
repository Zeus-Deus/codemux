import { create } from "zustand";

import { launchAgentChatPane } from "@/lib/agent-chat/launch-pane";
import { getHighestPriorityStatus } from "@/lib/pane-status";
import { toast } from "@/lib/toast";
import { useAppStore } from "@/stores/app-store";
import {
  agentChatClosePane,
  closePane,
  closeTab,
  reorderTabs,
  terminalForegroundJobs,
} from "@/tauri/commands";
import type {
  AgentChatProviderKind,
  AppStateSnapshot,
  PaneNodeSnapshot,
  WorkspaceSnapshot,
} from "@/tauri/types";

export interface CloseGuardPrompt {
  title: string;
  reason: string;
  confirm: () => void;
  cancel: () => void;
}

export const useCloseGuardStore = create<{
  prompt: CloseGuardPrompt | null;
  setPrompt: (prompt: CloseGuardPrompt | null) => void;
}>((set) => ({
  prompt: null,
  setPrompt: (prompt) => set({ prompt }),
}));

interface ClosedChat {
  threadId: string;
  provider: AgentChatProviderKind | null;
  cwd: string | null;
}

interface ClosedEntry {
  workspaceId: string;
  tabIndex: number | null;
  chats: ClosedChat[];
  toastId?: string | number;
}

const MAX_CLOSED = 10;
let closedStack: ClosedEntry[] = [];

type Leaf = Exclude<PaneNodeSnapshot, { kind: "split" }>;

function leaves(node: PaneNodeSnapshot): Leaf[] {
  return node.kind === "split" ? node.children.flatMap(leaves) : [node];
}

function findLeaf(node: PaneNodeSnapshot, paneId: string): Leaf | null {
  return leaves(node).find((leaf) => leaf.pane_id === paneId) ?? null;
}

async function closeRisk(
  appState: AppStateSnapshot,
  panes: Leaf[],
): Promise<string | null> {
  const status = getHighestPriorityStatus(
    panes.map((pane) => appState.pane_statuses[pane.pane_id]),
  );
  if (status === "working") return "The agent is still working. Closing stops it.";
  if (status === "permission")
    return "The agent is waiting for your answer. Closing stops it.";
  if (status === "monitoring")
    return "The agent is still monitoring in the background. Closing stops it.";

  const sessionIds = panes.flatMap((pane) =>
    pane.kind === "terminal" ? [pane.session_id] : [],
  );
  if (sessionIds.length === 0) return null;
  const jobs = await terminalForegroundJobs(sessionIds).catch(() => ({}));
  return describeJobs([...new Set(Object.values(jobs))]);
}

function describeJobs(jobs: string[]): string | null {
  const [first, second] = jobs;
  if (!first) return null;
  const end = "Closing ends them.";
  if (!second) return `${first} is still running. Closing ends it.`;
  if (jobs.length === 2) return `${first} and ${second} are still running. ${end}`;
  return `${first} and ${jobs.length - 1} others are still running. ${end}`;
}

function rememberChats(
  workspaceId: string,
  tabIndex: number | null,
  panes: Leaf[],
  title: string,
): void {
  const chats = panes.flatMap((pane): ClosedChat[] =>
    pane.kind === "agent_chat" && pane.thread_id
      ? [{ threadId: pane.thread_id, provider: pane.provider, cwd: pane.cwd }]
      : [],
  );
  if (chats.length === 0) return;
  const entry: ClosedEntry = { workspaceId, tabIndex, chats };
  closedStack = [...closedStack, entry].slice(-MAX_CLOSED);
  entry.toastId = toast.undoable({
    message: `Closed ${title}`,
    durationMs: 6000,
    onUndo: () => reopen(entry),
  });
}

function waitForPaneTab(workspaceId: string, paneId: string): Promise<string | null> {
  const find = (appState: AppStateSnapshot | null) => {
    const ws = appState?.workspaces.find((w) => w.workspace_id === workspaceId);
    const surface = ws?.surfaces.find((s) => findLeaf(s.root, paneId));
    return ws?.tabs.find((t) => t.surface_id === surface?.surface_id)?.tab_id ?? null;
  };
  const now = find(useAppStore.getState().appState);
  if (now) return Promise.resolve(now);
  return new Promise((resolve) => {
    const timer = setTimeout(() => {
      unsubscribe();
      resolve(null);
    }, 3000);
    const unsubscribe = useAppStore.subscribe((state) => {
      const tabId = find(state.appState);
      if (!tabId) return;
      clearTimeout(timer);
      unsubscribe();
      resolve(tabId);
    });
  });
}

async function reopen(entry: ClosedEntry): Promise<void> {
  if (!closedStack.includes(entry)) return;
  closedStack = closedStack.filter((e) => e !== entry);
  if (entry.toastId !== undefined) toast.dismiss(entry.toastId);
  let firstPaneId: string | null = null;
  for (const chat of entry.chats) {
    const paneId = await launchAgentChatPane(
      entry.workspaceId,
      chat.provider,
      chat.cwd,
      "new_tab",
      chat.threadId,
    );
    firstPaneId ??= paneId;
  }
  if (entry.tabIndex === null || !firstPaneId) return;
  const tabId = await waitForPaneTab(entry.workspaceId, firstPaneId);
  const ws = useAppStore
    .getState()
    .appState?.workspaces.find((w) => w.workspace_id === entry.workspaceId);
  if (!tabId || !ws) return;
  const order = ws.tabs.map((t) => t.tab_id).filter((id) => id !== tabId);
  order.splice(Math.min(entry.tabIndex, order.length), 0, tabId);
  await reorderTabs(entry.workspaceId, order);
}

export function reopenClosedTab(): boolean {
  const entry = closedStack[closedStack.length - 1];
  if (!entry) return false;
  reopen(entry).catch((err) => {
    toast.error("Couldn't reopen the chat", {
      description: err instanceof Error ? err.message : String(err),
    });
  });
  return true;
}

async function guardedClose(
  title: string,
  panes: Leaf[],
  close: () => Promise<unknown>,
  remember: () => void,
): Promise<void> {
  const run = () =>
    close()
      .then(remember)
      .catch((error) => { toast.failure(`Couldn't close ${title}`, error); });
  const appState = useAppStore.getState().appState;
  const reason = appState && panes.length > 0 ? await closeRisk(appState, panes) : null;
  if (!reason) return run();
  const store = useCloseGuardStore.getState();
  store.prompt?.cancel();
  return new Promise((resolve) => {
    let settled = false;
    const answer = (confirmed: boolean) => {
      if (settled) return;
      settled = true;
      if (useCloseGuardStore.getState().prompt === prompt) store.setPrompt(null);
      if (confirmed) void run().then(resolve);
      else resolve();
    };
    const prompt: CloseGuardPrompt = {
      title,
      reason,
      confirm: () => answer(true),
      cancel: () => answer(false),
    };
    store.setPrompt(prompt);
  });
}

function findWorkspace(workspaceId: string): WorkspaceSnapshot | undefined {
  return useAppStore
    .getState()
    .appState?.workspaces.find((w) => w.workspace_id === workspaceId);
}

export function requestCloseTab(workspaceId: string, tabId: string): Promise<void> {
  const ws = findWorkspace(workspaceId);
  const tabIndex = ws?.tabs.findIndex((t) => t.tab_id === tabId) ?? -1;
  const tab = ws?.tabs[tabIndex];
  const surface = ws?.surfaces.find((s) => s.surface_id === tab?.surface_id);
  const panes = surface ? leaves(surface.root) : [];
  const title = tab?.title || "tab";
  return guardedClose(
    title,
    panes,
    () => closeTab(workspaceId, tabId),
    () => rememberChats(workspaceId, tabIndex < 0 ? null : tabIndex, panes, title),
  );
}

export function requestClosePane(paneId: string): Promise<void> {
  const workspaces = useAppStore.getState().appState?.workspaces ?? [];
  for (const ws of workspaces) {
    for (const surface of ws.surfaces) {
      const pane = findLeaf(surface.root, paneId);
      if (!pane) continue;
      const title = pane.title || "pane";
      return guardedClose(
        title,
        [pane],
        () => pane.kind === "agent_chat" ? agentChatClosePane(paneId) : closePane(paneId),
        () => rememberChats(ws.workspace_id, null, [pane], title),
      );
    }
  }
  return guardedClose("pane", [], () => closePane(paneId), () => {});
}

export function resetClosedTabsForTest(): void {
  closedStack = [];
}
