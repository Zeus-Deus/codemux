import { createContext, type MouseEvent } from "react";

import { useUIStore } from "@/stores/ui-store";

export type OpenSubagent = (id: string, inMain?: boolean) => void;

export const SubagentNavigationContext = createContext<{
  open?: OpenSubagent;
  jump?: { cardId: string; subagentId?: string; nonce: number } | null;
}>({});

export function subagentClickProps(open: (inMain: boolean) => void) {
  return {
    onClick: (event: MouseEvent<HTMLButtonElement>) => open(event.ctrlKey || event.metaKey),
    onMouseDown: (event: MouseEvent<HTMLButtonElement>) => {
      if (event.button === 1) event.preventDefault();
    },
    onAuxClick: (event: MouseEvent<HTMLButtonElement>) => {
      if (event.button !== 1) return;
      event.preventDefault();
      open(true);
    },
  };
}

export function subagentPaneId(threadId: string, subagentId: string): `subagent:${string}:${string}` {
  return `subagent:${encodeURIComponent(threadId)}:${encodeURIComponent(subagentId)}`;
}

export function readSubagentPaneId(pane: string | null) {
  if (!pane?.startsWith("subagent:")) return null;
  const [, threadId, subagentId] = pane.split(":");
  if (!threadId || !subagentId) return null;
  try {
    return { threadId: decodeURIComponent(threadId), subagentId: decodeURIComponent(subagentId) };
  } catch {
    return null;
  }
}

export function openSubagent(
  workspaceId: string | null | undefined,
  threadId: string,
  id: string,
  inMain: boolean,
) {
  const ui = useUIStore.getState();
  if (inMain || !workspaceId) {
    if (ui.rightPanelMaximized) useUIStore.setState({ rightPanelMaximized: false });
    ui.requestEnterSubagent(threadId, id);
  } else {
    ui.setRightPanelTab(workspaceId, subagentPaneId(threadId, id));
  }
}
