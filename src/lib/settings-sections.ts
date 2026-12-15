import type { LucideIcon } from "lucide-react";
import {
  Archive,
  Palette,
  Code2,
  TerminalSquare,
  GitBranch,
  Keyboard,
  Bell,
  Bot,
  Zap,
  FolderCog,
  UserCircle,
  Globe,
  RotateCcw,
  ShieldCheck,
  BookOpen,
  Info,
  Laptop,
  Plug,
  Sparkles,
  MonitorSmartphone,
  GitPullRequest,
  ChartColumn,
  CircleArrowUp,
  Workflow,
  Boxes,
  Blocks,
  SlidersHorizontal,
  Cable,
} from "lucide-react";

export type Section =
  | "plugins"
  | "usage"
  | "interface"
  | "account"
  | "appearance"
  | "editor"
  | "terminal"
  | "presets"
  | "projects"
  | "archive"
  | "git"
  | "source_control"
  | "agent"
  | "workflows"
  | "providers"
  | "permissions"
  | "skills"
  | "mcp"
  | "hosts"
  | "remote_access"
  | "outside_assistants"
  | "updates"
  | "browser"
  | "shortcuts"
  | "notifications"
  | "session_restore"
  | "about";

export interface SettingsSectionItem {
  id: Section;
  label: string;
  icon: LucideIcon;
}

export type SettingsPageId =
  | "general"
  | "appearance"
  | "agents"
  | "providers"
  | "usage"
  | "extensions"
  | "workspaces"
  | "tools"
  | "git"
  | "connections"
  | "system";

export interface SettingsPage {
  id: SettingsPageId;
  label: string;
  icon: LucideIcon;
  description: string;
  sections: SettingsSectionItem[];
}

export function buildSettingsPages(agentChatEnabled: boolean): SettingsPage[] {
  const chatOnly = (items: SettingsSectionItem[]) => (agentChatEnabled ? items : []);
  const pages: SettingsPage[] = [
    {
      id: "general",
      label: "General",
      icon: SlidersHorizontal,
      description: "Your account, notifications and keyboard shortcuts.",
      sections: [
        { id: "account", label: "Account", icon: UserCircle },
        { id: "notifications", label: "Notifications", icon: Bell },
        { id: "shortcuts", label: "Shortcuts", icon: Keyboard },
      ],
    },
    {
      id: "appearance",
      label: "Appearance",
      icon: Palette,
      description: "",
      sections: [{ id: "appearance", label: "Appearance", icon: Palette }],
    },
    {
      id: "agents",
      label: "Agents",
      icon: Bot,
      description: "How agent sessions look, how chats behave, and what agents may do.",
      sections: [
        { id: "interface", label: "Chat interface", icon: Sparkles },
        { id: "agent", label: "Models & behavior", icon: Bot },
        ...chatOnly([
          { id: "permissions", label: "Permissions", icon: ShieldCheck },
          { id: "workflows", label: "Workflows", icon: Workflow },
        ]),
      ],
    },
    {
      id: "providers",
      label: "Providers",
      icon: Boxes,
      description: "",
      sections: [{ id: "providers", label: "Providers", icon: Boxes }],
    },
    {
      id: "usage",
      label: "Usage",
      icon: ChartColumn,
      description: "",
      sections: chatOnly([{ id: "usage", label: "Usage", icon: ChartColumn }]),
    },
    {
      id: "extensions",
      label: "Extensions",
      icon: Blocks,
      description: "Plugins, MCP servers and skills that add to what agents and Codemux can do.",
      sections: [
        { id: "plugins", label: "Plugins", icon: Blocks },
        ...chatOnly([
          { id: "mcp", label: "MCP servers", icon: Plug },
          { id: "skills", label: "Skills", icon: BookOpen },
        ]),
      ],
    },
    {
      id: "workspaces",
      label: "Workspaces",
      icon: FolderCog,
      description: "Project scripts, launch presets, and what happens to sessions over time.",
      sections: [
        { id: "projects", label: "Projects", icon: FolderCog },
        { id: "presets", label: "Presets", icon: Zap },
        { id: "session_restore", label: "Session restore", icon: RotateCcw },
        { id: "archive", label: "Archive", icon: Archive },
      ],
    },
    {
      id: "tools",
      label: "Tools",
      icon: TerminalSquare,
      description: "The editor, terminal and browser you and your agents work through.",
      sections: [
        { id: "editor", label: "Editor", icon: Code2 },
        { id: "terminal", label: "Terminal", icon: TerminalSquare },
        { id: "browser", label: "Browser", icon: Globe },
      ],
    },
    {
      id: "git",
      label: "Git",
      icon: GitBranch,
      description: "Branches and commits, and the hosting service each checkout talks to.",
      sections: [
        { id: "git", label: "Git", icon: GitBranch },
        { id: "source_control", label: "Source control", icon: GitPullRequest },
      ],
    },
    {
      id: "connections",
      label: "Connections",
      icon: MonitorSmartphone,
      description: "Reach this machine from other devices and outside assistants.",
      sections: [
        { id: "hosts", label: "Devices", icon: Laptop },
        { id: "remote_access", label: "Remote access", icon: MonitorSmartphone },
        { id: "outside_assistants", label: "Outside assistants", icon: Cable },
      ],
    },
    {
      id: "system",
      label: "System",
      icon: Info,
      description: "Updates for Codemux and every coding agent, and details about this build.",
      sections: [
        { id: "updates", label: "Updates", icon: CircleArrowUp },
        { id: "about", label: "About", icon: Info },
      ],
    },
  ];
  return pages.filter((page) => page.sections.length > 0);
}

export function settingsSectionsFor(agentChatEnabled: boolean): SettingsSectionItem[] {
  return buildSettingsPages(agentChatEnabled).flatMap((page) => page.sections);
}

export const SETTINGS_SECTIONS = settingsSectionsFor(true);

export function settingsPageFor(
  section: string,
  agentChatEnabled: boolean,
): SettingsPage | undefined {
  return buildSettingsPages(agentChatEnabled).find((page) =>
    page.sections.some((item) => item.id === section),
  );
}

export function isSettingsSectionAvailable(
  id: string,
  agentChatEnabled: boolean,
): id is Section {
  return settingsPageFor(id, agentChatEnabled) !== undefined;
}
