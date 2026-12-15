import { codemuxToolPresentation } from "@/lib/agent-chat/codemux-tool-presentation";
import {
  BookOpen,
  Bot,
  CheckSquare,
  FileText,
  FolderSearch,
  Globe,
  GitBranch,
  ListPlus,
  Pencil,
  Search,
  Terminal,
  Wrench,
  type LucideIcon,
} from "lucide-react";

import { isWorkspaceLaunchToolName } from "@/lib/agent-chat/workspace-launch";

import { isDelegateToolName } from "@/lib/agent-chat/delegation";
import { isSuggestToolName } from "@/lib/agent-chat/follow-ups";

export type ToolCategory =
  | "search"
  | "file"
  | "terminal"
  | "web"
  | "agent"
  | "other";

const CATEGORY_BY_TOOL: Record<string, ToolCategory> = {
  Grep: "search",
  Glob: "search",
  WebSearch: "search",
  Read: "file",
  Write: "file",
  Edit: "file",
  MultiEdit: "file",
  NotebookEdit: "file",
  Bash: "terminal",
  WebFetch: "web",
  Task: "agent",
  Agent: "agent",
};

export function toolCategory(toolName: string): ToolCategory {
  if (codemuxToolPresentation(toolName) || isDelegateToolName(toolName) || isSuggestToolName(toolName) || isWorkspaceLaunchToolName(toolName)) return "agent";
  return CATEGORY_BY_TOOL[toolName] ?? "other";
}

const ICON_BY_TOOL: Record<string, LucideIcon> = {
  Read: FileText,
  Write: Pencil,
  Edit: Pencil,
  MultiEdit: Pencil,
  Bash: Terminal,
  Glob: FolderSearch,
  Grep: Search,
  WebFetch: Globe,
  WebSearch: Globe,
  TodoWrite: CheckSquare,
  NotebookEdit: BookOpen,
  Task: Bot,
  Agent: Bot,
};

export function toolIcon(toolName: string): LucideIcon {
  const presentation = codemuxToolPresentation(toolName);
  if (presentation) return presentation.icon;
  if (isWorkspaceLaunchToolName(toolName)) return GitBranch;
  if (isDelegateToolName(toolName)) return Bot;
  if (isSuggestToolName(toolName)) return ListPlus;
  return ICON_BY_TOOL[toolName] ?? Wrench;
}
