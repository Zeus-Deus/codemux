import { isRemoteClient } from "@/components/remote/is-remote-client";
import { isMobileLayout } from "@/hooks/use-mobile-layout";
import { settingsSectionsFor, type Section } from "./settings-sections";

export interface SettingsSearchEntry {
  section: Section;
  label: string;
  /** Alternate heading on phones, where the navigation differs. */
  mobileLabel?: string;
  keywords?: string;
  desktopOnly?: boolean;
  agentChatOnly?: boolean;
  signedInOnly?: boolean;
}

const SECTION_KEYWORDS: Partial<Record<Section, string>> = {
  account: "profile sign in login user",
  appearance: "theme look style colors",
  notifications: "alerts sounds phone push install home screen",
  shortcuts: "keyboard keybinds keybindings hotkeys bindings",
  workflows: "orchestration parallel agents subagents /workflow planner",
  providers: "agents claude codex cursor grok antigravity gemini opencode hermes acp accounts chatgpt sign in install",
  agent: "agent ai models defaults behaviour",
  interface: "interface agent chat gui classic cli mode",
  permissions: "allow deny ask tool rules approvals",
  skills: "skill sync import export",
  mcp: "model context protocol servers tools",
  usage: "cost tokens spend limits quota",
  projects: "scripts worktree repository",
  presets: "launcher quick launch agents",
  archive: "archived workspaces restore delete",
  session_restore: "scrollback history restart",
  editor: "ide vscode cursor zed open files",
  terminal: "shell console",
  browser: "web preview viewport cookies",
  git: "branch commit merge",
  source_control: "github gitlab forgejo gh glab pull request hosting",
  plugins: "extensions add-ons addons install catalog github",
  hosts: "devices machines hosts ssh cloud remote",
  remote_access: "phone mobile pairing qr web browser access",
  outside_assistants: "mcp inbound external agents claude code codex hermes bot token oauth connector stdio",
  updates: "update all upgrade version providers agents cli claude codex mise omarchy npm devices",
  about: "version update diagnostics logs reset help bug report",
};

export const SETTINGS_SEARCH_ENTRIES: readonly SettingsSearchEntry[] = [
  { section: "account", label: "Email", signedInOnly: true },
  { section: "account", label: "Skills sync", keywords: "devices sync", agentChatOnly: true, signedInOnly: true, desktopOnly: true },
  { section: "account", label: "Sign out of Codemux", keywords: "session log out logout", signedInOnly: true, desktopOnly: true },

  { section: "appearance", label: "Typography", keywords: "font size interface zoom text" },
  { section: "appearance", label: "Developer font", keywords: "monospace code terminal font family" },
  { section: "appearance", label: "Resource monitor", keywords: "cpu memory title bar" },
  { section: "appearance", label: "Theme", keywords: "colors palette dark light custom studio" },
  { section: "appearance", label: "Density", keywords: "compact comfortable spacing padding" },
  { section: "appearance", label: "Reduce motion", keywords: "reduce animations movement" },
  { section: "appearance", label: "Time format", keywords: "clock system 12-hour 24-hour" },
  { section: "appearance", label: "Wrap code in chat", keywords: "soft wrap code blocks lines" },
  { section: "appearance", label: "Sidebar", mobileLabel: "Workspace list", keywords: "sidebar workspace cards inbox" },
  { section: "appearance", label: "Show git stats", keywords: "ahead diff numbers branch" },
  { section: "appearance", label: "Auto-settle idle work", keywords: "settled sweep idle inbox" },

  { section: "notifications", label: "Notification sounds", keywords: "sound audio chime", desktopOnly: true },
  { section: "notifications", label: "Desktop notifications", keywords: "alert popup", desktopOnly: true },

  { section: "providers", label: "Codex", keywords: "chatgpt plan accounts sign in subscription openai" },
  { section: "providers", label: "Claude", keywords: "anthropic sign in" },
  { section: "providers", label: "Hermes", keywords: "hermes acp profiles default profile" },
  { section: "providers", label: "Add custom agent", keywords: "custom acp harness executable kimi gemini", desktopOnly: true },

  { section: "agent", label: "Default model", keywords: "new chat provider effort", agentChatOnly: true },
  { section: "agent", label: "Utility agent", keywords: "handoff model haiku luna cheap", desktopOnly: true },
  { section: "agent", label: "Let agents work with other chats", keywords: "delegation handoff tasks collaboration messages permissions", agentChatOnly: true, desktopOnly: true },
  { section: "agent", label: "Per-turn revert checkpoints", keywords: "checkpoints undo rewind snapshot", agentChatOnly: true, desktopOnly: true },
  { section: "agent", label: "Resume automatically after usage limits reset", keywords: "auto resume rate limit", agentChatOnly: true, desktopOnly: true },
  { section: "agent", label: "Background compaction", keywords: "context summary summaries tokens async compact codex claude opencode hermes", agentChatOnly: true, desktopOnly: true },
  { section: "agent", label: "Auto-resume agents after restart", keywords: "auto resume restart quit crash continue", agentChatOnly: true, desktopOnly: true },
  { section: "agent", label: "Desktop-size background browser", keywords: "viewport peek screenshot", agentChatOnly: true },
  { section: "workflows", label: "Which agents can be used", keywords: "providers same mix models planner", agentChatOnly: true, desktopOnly: true },
  { section: "workflows", label: "File changes", keywords: "edits writes read-only review apply", agentChatOnly: true, desktopOnly: true },
  { section: "workflows", label: "Run size", keywords: "parallel agents limits time concurrency", agentChatOnly: true, desktopOnly: true },
  { section: "workflows", label: "Token budget", keywords: "cost limit cap", agentChatOnly: true, desktopOnly: true },
  { section: "workflows", label: "Workflow button in the composer", keywords: "shortcut icon message box", agentChatOnly: true, desktopOnly: true },

  { section: "interface", label: "Agent Chat GUI", keywords: "classic cli terminal mode" },

  { section: "projects", label: "Worktree includes", keywords: ".codemuxinclude copy env files" },
  { section: "projects", label: "Setup", keywords: "setup script install bootstrap" },
  { section: "projects", label: "Teardown", keywords: "cleanup script" },
  { section: "projects", label: "Run", keywords: "dev server command start" },
  { section: "projects", label: "Environment variables", keywords: "env" },

  { section: "presets", label: "Show preset bar", keywords: "quick launch bar", desktopOnly: true },
  { section: "presets", label: "Your presets", keywords: "launcher agent command" },

  { section: "session_restore", label: "Enable session restore", keywords: "restore terminals restart" },
  { section: "session_restore", label: "Scrollback lines", keywords: "history buffer" },
  { section: "session_restore", label: "Max disk usage", keywords: "storage space size" },

  { section: "editor", label: "Default editor", keywords: "ide vscode cursor zed open files" },

  { section: "terminal", label: "Font", keywords: "terminal font size family" },
  { section: "terminal", label: "Cursor style", keywords: "caret block bar underline" },
  { section: "terminal", label: "Color theme", keywords: "ansi colors omarchy" },

  { section: "browser", label: "Default viewport", keywords: "size resolution screen" },
  { section: "browser", label: "Profile storage", keywords: "cache size disk" },
  { section: "browser", label: "Clear cookies & site data", keywords: "cookies session storage", desktopOnly: true },
  { section: "browser", label: "Clear all browser data", keywords: "reset cache profile", desktopOnly: true },

  { section: "git", label: "Default base branch", keywords: "main master branch" },
  { section: "git", label: "AI tools", desktopOnly: true },
  { section: "git", label: "AI commit messages", keywords: "generate commit", desktopOnly: true },

  { section: "outside_assistants", label: "On this computer", keywords: "local stdio command", desktopOnly: true },
  { section: "outside_assistants", label: "Over the network", keywords: "http url https tailscale origin port", desktopOnly: true },
  { section: "outside_assistants", label: "Assistants with access", keywords: "tokens revoke approve oauth sign in", desktopOnly: true },

  { section: "about", label: "Version", keywords: "build channel release" },
  { section: "about", label: "Updates", keywords: "check update upgrade" },
  { section: "about", label: "Performance diagnostics", keywords: "perf debug report bug slow" },
  { section: "about", label: "Logs", keywords: "log file folder debug", desktopOnly: true },
  { section: "about", label: "Reset settings", keywords: "defaults restore factory", desktopOnly: true },
];

export interface SettingsSearchResult {
  section: Section;
  sectionLabel: string;
  anchor: string | null;
  label: string;
  matchedKeyword?: string;
}

export interface SettingsSearchGroup {
  section: Section;
  sectionLabel: string;
  results: SettingsSearchResult[];
}

function tokens(query: string): string[] {
  return query.toLowerCase().split(/\s+/).filter(Boolean);
}

function rank(label: string, needles: string[]): number {
  const text = label.toLowerCase();
  const first = needles[0];
  if (text.startsWith(first)) return 0;
  if (new RegExp(`\\b${escapeRegExp(first)}`).test(text)) return 1;
  if (text.includes(first)) return 2;
  return 3;
}

function keywordHint(label: string, keywords: string, needles: string[]): string | undefined {
  const text = label.toLowerCase();
  if (needles.some((n) => text.includes(n))) return undefined;
  return keywords
    .split(/\s+/)
    .find((word) => needles.some((n) => word.toLowerCase().includes(n)));
}

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function searchSettings(
  query: string,
  agentChatEnabled: boolean,
  signedIn: boolean,
): SettingsSearchGroup[] {
  const needles = tokens(query);
  if (needles.length === 0) return [];
  const score = (result: SettingsSearchResult) => rank(result.label, needles);
  const remote = isRemoteClient();
  const mobile = isMobileLayout();

  const groups: SettingsSearchGroup[] = [];
  for (const item of settingsSectionsFor(agentChatEnabled)) {
    const sectionKeywords = SECTION_KEYWORDS[item.id] ?? "";
    const sectionText = `${item.label} ${sectionKeywords}`.toLowerCase();
    const pageMatches = needles.every((n) => sectionText.includes(n));
    const results: SettingsSearchResult[] = pageMatches
      ? [
          {
            section: item.id,
            sectionLabel: item.label,
            anchor: null,
            label: item.label,
            matchedKeyword: keywordHint(item.label, sectionKeywords, needles),
          },
        ]
      : [];

    for (const entry of SETTINGS_SEARCH_ENTRIES) {
      if (entry.section !== item.id) continue;
      if (remote && entry.desktopOnly) continue;
      if (!agentChatEnabled && entry.agentChatOnly) continue;
      if (!signedIn && entry.signedInOnly) continue;
      const label = mobile && entry.mobileLabel ? entry.mobileLabel : entry.label;
      const rowText = `${label} ${entry.keywords ?? ""}`.toLowerCase();
      if (!needles.every((n) => rowText.includes(n) || sectionText.includes(n))) continue;
      if (pageMatches && !needles.some((n) => rowText.includes(n))) continue;
      results.push({
        section: item.id,
        sectionLabel: item.label,
        anchor: label,
        label,
        matchedKeyword: keywordHint(label, `${entry.keywords ?? ""} ${sectionKeywords}`, needles),
      });
    }

    if (results.length === 0) continue;
    results.sort((a, b) => score(a) - score(b));
    groups.push({ section: item.id, sectionLabel: item.label, results });
  }
  return groups.sort((a, b) => score(a.results[0]) - score(b.results[0]));
}

export function settingsPagesForQuery(
  needle: string,
  agentChatEnabled: boolean,
  signedIn: boolean,
  cap = 5,
): Section[] {
  const typed = needle.trim().toLowerCase();
  const rest = typed.replace(/^settings?(\s+|$)/, "");
  if (rest !== typed) {
    return rest === ""
      ? settingsSectionsFor(agentChatEnabled).map((i) => i.id)
      : searchSettings(rest, agentChatEnabled, signedIn).map((g) => g.section);
  }
  if (typed.length < 2) return [];
  return searchSettings(typed, agentChatEnabled, signedIn)
    .slice(0, cap)
    .map((g) => g.section);
}

export function splitHighlight(text: string, query: string): string[] {
  const needles = tokens(query)
    .map(escapeRegExp)
    .sort((a, b) => b.length - a.length);
  if (needles.length === 0) return [text];
  return text.split(new RegExp(`(${needles.join("|")})`, "gi"));
}
