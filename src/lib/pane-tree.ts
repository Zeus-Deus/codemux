import type { PaneNodeSnapshot } from "@/tauri/types";

export function findChatPane(
  root: PaneNodeSnapshot,
): PaneNodeSnapshot | null {
  if (root.kind === "agent_chat") return root;
  if (root.kind === "split") {
    for (const child of root.children) {
      const found = findChatPane(child);
      if (found) return found;
    }
  }
  return null;
}

export function hasAnyPane(root: PaneNodeSnapshot | null): boolean {
  if (!root) return false;
  if (root.kind === "split") {
    return root.children.some(hasAnyPane);
  }
  return true;
}
