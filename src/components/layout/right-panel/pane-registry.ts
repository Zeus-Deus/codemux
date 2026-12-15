/**
 * Right-panel pane deck — the registry.
 *
 * The right panel used to be four hard-coded tabs sharing a fixed width.
 * It is now a deck: panes are *declared here*, opened and closed like
 * editor tabs, and persisted per workspace in `ui-store`. Adding a pane
 * means adding a {@link PaneMeta} entry plus a body case in
 * `right-panel.tsx` — never another `<TabsTrigger>` welded into the strip.
 *
 * Two kinds of pane id exist (see `RightPanelTab` in `ui-store`):
 *   - core panes — a fixed string (`"changes"`, `"tasks"`, …)
 *   - doc panes  — `doc:<absolute path>`, one per opened file
 *
 * Availability is separate from openness. `files`/`changes`/`review`/`diff`/
 * `browser` are always available; `tasks`, `orchestration`, `subagents` and
 * `side-chat` only exist while the focused thread has the data behind them, and
 * auto-open when it appears (unless the user closed them — see
 * `rightPanelDismissedPanes`).
 *
 * `browser` is a real deck pane, not a jump-out: it hosts the workspace's
 * one agent browser session, the same
 * Chromium the `codemux browser` CLI and MCP tools drive. Opening it docks
 * that session here rather than spawning a second browser.
 */
import {
  Bot,
  Network,
  Folder,
  GitCompare,
  GitPullRequest,
  Globe,
  ListChecks,
  MessageCircleReply,
  Waypoints,
  Workflow,
  type LucideIcon,
} from "lucide-react";

import type { RightPanelCorePane, RightPanelTab } from "@/stores/ui-store";

export interface PaneMeta {
  id: RightPanelCorePane;
  label: string;
  icon: LucideIcon;
  description: string;
  conditional?: boolean;
}

export const PANE_REGISTRY: readonly PaneMeta[] = [
  {
    id: "files",
    label: "Files",
    icon: Folder,
    description: "Browse and read the workspace tree.",
  },
  {
    id: "changes",
    label: "Changes",
    icon: Waypoints,
    description: "Stage, unstage and commit your work.",
  },
  {
    id: "diff",
    label: "Diff",
    icon: GitCompare,
    description: "Read one file's changes side by side.",
  },
  {
    id: "review",
    label: "Review",
    icon: GitPullRequest,
    description: "Follow the pull request and its checks.",
  },
  {
    id: "browser",
    label: "Browser",
    icon: Globe,
    description: "Open a local app or URL beside the chat.",
  },
  {
    id: "workflows",
    label: "Workflows",
    icon: Network,
    description: "Run dynamic tasks across your providers.",
  },
  {
    id: "tasks",
    label: "Tasks",
    icon: ListChecks,
    description: "Track what the agent is working through.",
    conditional: true,
  },
  {
    id: "subagents",
    label: "Subagents",
    icon: Bot,
    description: "Watch delegated agents as they run.",
    conditional: true,
  },
  {
    id: "side-chat",
    label: "Side chat",
    icon: MessageCircleReply,
    description: "Ask a side question without adding to the chat.",
    conditional: true,
  },
  {
    id: "orchestration",
    label: "Orchestration",
    icon: Workflow,
    description: "Follow the phases of a workflow run.",
    conditional: true,
  },
];

const BY_ID = new Map(PANE_REGISTRY.map((meta) => [meta.id, meta]));

export function paneMeta(id: RightPanelCorePane): PaneMeta | null {
  return BY_ID.get(id) ?? null;
}

export const CONDITIONAL_PANES: readonly RightPanelCorePane[] =
  PANE_REGISTRY.filter((meta) => meta.conditional).map((meta) => meta.id);

const DOC_PREFIX = "doc:";

export function docPaneId(filePath: string): RightPanelTab {
  return `${DOC_PREFIX}${filePath}`;
}

export function docEditorTabId(workspaceId: string, filePath: string): string {
  return `right-panel:${workspaceId}:${filePath}`;
}

export function docPanePath(id: RightPanelTab): string | null {
  return id.startsWith(DOC_PREFIX) ? id.slice(DOC_PREFIX.length) : null;
}

export function isPluginPane(id: string): id is `plugin:${string}:${string}` {
  return /^plugin:(?:[a-z0-9-]{1,64}|@[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}):[^:]+$/.test(id);
}

export function isCorePane(id: RightPanelTab): id is RightPanelCorePane {
  return BY_ID.has(id as RightPanelCorePane);
}
