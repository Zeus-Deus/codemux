import type * as React from "react";

import {
  Bug,
  Cpu,
  ListTodo,
  MessageCircleQuestion,
  MessageCircleReply,
  RotateCcw,
  SquareSlash,
  Workflow,
  type LucideIcon,
} from "lucide-react";

import type { ChatMode } from "@/stores/agent-chat-store";
import type { ProviderSlashCommand } from "@/tauri/commands";

import { DEBUG_MODE_DESCRIPTION } from "./mode-compatibility";
import type { AgentChatProviderKind } from "@/tauri/types";
import { sessionProviderLabel } from "./session-mentions";
import type { ActivePillMode } from "@/components/chat/pickers/ModeTab";

import { type GoalSubcommandWord } from "./goal";

export interface SlashCommandItem {
  id: string;
  label: string;
  description?: string;
  searchDescription?: string;
  command: string;
  icon?: LucideIcon;
  identity?: {
    provider: AgentChatProviderKind | "codemux";
    kind: "skill" | "command";
    label: string;
  };
  iconClassName?: string;
  onSelect: () => void;
  group: string;
  disabled?: boolean;
  rightAdornment?: React.ReactNode;
  rightAdornmentInteractive?: boolean;
  stacked?: boolean;
  argumentHint?: string;
}

export interface SlashAnchor {
  start: number;
  trigger?: "$";
  query: string;
  command?: string;
}

export type MentionAnchor = SlashAnchor;

export function findTriggerAtCursor(
  value: string,
  cursor: number,
  trigger: "/" | "@" | "$",
): SlashAnchor | null {
  if (cursor < 0 || cursor > value.length) return null;
  for (let i = cursor - 1; i >= 0; i--) {
    const ch = value[i];
    if (ch === trigger) {
      const before = i === 0 ? "" : value[i - 1];
      if (before === "" || /\s/.test(before)) {
        return { start: i, query: value.slice(i + 1, cursor) };
      }
      return null;
    }
    if (ch && /\s/.test(ch)) return null;
  }
  return null;
}

export function findSlashAtCursor(
  value: string,
  cursor: number,
): SlashAnchor | null {
  return findTriggerAtCursor(value, cursor, "/");
}

export interface SlashCommandContext {
  hasActiveGoal: boolean;
}

export interface SlashSubcommand {
  name: string;
  description: string;
  requiresActiveGoal?: boolean;
}

interface SlashCommandSpec {
  subcommands: readonly SlashSubcommand[];
  argumentPlaceholder?: (context: SlashCommandContext) => string;
}

const GOAL_SUBCOMMANDS: ReadonlyArray<
  SlashSubcommand & { name: GoalSubcommandWord }
> = [
  {
    name: "resume",
    description: "Resume the goal after an interruption",
    requiresActiveGoal: true,
  },
  {
    name: "clear",
    description: "Clear the current goal",
    requiresActiveGoal: true,
  },
  {
    name: "status",
    description: "Show the goal's progress",
    requiresActiveGoal: true,
  },
  {
    name: "pause",
    description: "Pause working on the goal",
    requiresActiveGoal: true,
  },
];

const SLASH_COMMAND_SPECS: ReadonlyMap<string, SlashCommandSpec> = new Map([
  [
    "goal",
    {
      subcommands: GOAL_SUBCOMMANDS,
      argumentPlaceholder: ({ hasActiveGoal }) =>
        hasActiveGoal
          ? "describe a new goal, or pick an option above"
          : "describe the goal to work toward",
    },
  ],
]);

export function subcommandsFor(name: string): readonly SlashSubcommand[] {
  return SLASH_COMMAND_SPECS.get(name.toLowerCase())?.subcommands ?? [];
}

export function availableSubcommands(
  name: string,
  context: SlashCommandContext,
): readonly SlashSubcommand[] {
  return subcommandsFor(name).filter(
    (sub) => !sub.requiresActiveGoal || context.hasActiveGoal,
  );
}

export function cleanArgumentHint(hint: string | undefined): string | null {
  const trimmed = hint?.trim() ?? "";
  if (!trimmed) return null;
  const wrapped = /^(?:<([^<>[\]]*)>|\[([^<>[\]]*)\])$/.exec(trimmed);
  const inner = wrapped ? (wrapped[1] ?? wrapped[2] ?? "").trim() : trimmed;
  return inner || null;
}

export function slashArgumentPlaceholder({
  value,
  caretAtEnd,
  commands,
  context,
}: {
  value: string;
  caretAtEnd: boolean;
  commands: ReadonlyArray<Pick<SlashCommandItem, "label" | "argumentHint">>;
  context: SlashCommandContext;
}): string | null {
  if (!caretAtEnd) return null;
  const match = /^[ \t]*\/([^\s/]+) $/.exec(value);
  if (!match) return null;
  const name = match[1]!.toLowerCase();
  const command = commands.find((c) => c.label.toLowerCase() === name);
  if (!command) return null;
  const spec = SLASH_COMMAND_SPECS.get(name);
  if (spec?.argumentPlaceholder) return spec.argumentPlaceholder(context);
  return cleanArgumentHint(command.argumentHint);
}

export function findSlashArgAtCursor(
  value: string,
  cursor: number,
): SlashAnchor | null {
  if (cursor < 0 || cursor > value.length) return null;
  const match = /^(\s*)\/([^\s/]+)[ \t]([\w-]*)$/.exec(value.slice(0, cursor));
  if (!match) return null;
  const command = match[2]!;
  if (subcommandsFor(command).length === 0) return null;
  return { start: match[1]!.length, query: match[3]!, command };
}

export function findSlashContextAtCursor(
  value: string,
  cursor: number,
): SlashAnchor | null {
  const skill = findTriggerAtCursor(value, cursor, "$");
  return findSlashAtCursor(value, cursor) ?? findSlashArgAtCursor(value, cursor)
    ?? (skill ? { ...skill, trigger: "$" } : null);
}

export function buildSubcommandItems(
  command: string,
  query: string,
  context: SlashCommandContext,
): SlashCommandItem[] {
  const q = query.toLowerCase();
  return availableSubcommands(command, context)
    .filter((sub) => sub.name.startsWith(q))
    .map((sub) => ({
      id: `subcommand:${command}:${sub.name}`,
      label: sub.name,
      description: sub.description,
      command: `/${command} ${sub.name}`,
      icon: SquareSlash,
      group: `/${command}`,
      onSelect: () => {},
    }));
}

export type MentionCategory = "file" | "folder" | "issue" | "pr" | "session";

export interface ParsedMentionQuery {
  category: MentionCategory;
  filter: string;
}

export function parseMentionQuery(query: string): ParsedMentionQuery {
  const match = query.match(/^(file|folder|issue|pr|session):(.*)$/i);
  if (match) {
    const category = match[1]!.toLowerCase() as MentionCategory;
    return { category, filter: match[2] ?? "" };
  }
  return { category: "file", filter: query };
}

export function findMentionAtCursor(
  value: string,
  cursor: number,
): MentionAnchor | null {
  return findTriggerAtCursor(value, cursor, "@");
}

const DESCRIPTION_MATCH_MIN_LENGTH = 3;

export function filterSlashItems(
  items: SlashCommandItem[],
  query: string,
): SlashCommandItem[] {
  if (!query) return items;
  const q = query.toLowerCase();
  const groups = new Map<
    string,
    { names: SlashCommandItem[]; descriptions: SlashCommandItem[] }
  >();
  const bucketFor = (group: string) => {
    let bucket = groups.get(group);
    if (!bucket) {
      bucket = { names: [], descriptions: [] };
      groups.set(group, bucket);
    }
    return bucket;
  };
  const searchDescriptions = q.length >= DESCRIPTION_MATCH_MIN_LENGTH;
  for (const item of items) {
    if (
      item.command.toLowerCase().startsWith(`/${q}`) ||
      item.command.toLowerCase().startsWith(`$${q}`) ||
      item.label.toLowerCase().includes(q)
    ) {
      bucketFor(item.group).names.push(item);
    } else if (
      searchDescriptions &&
      (item.searchDescription ?? item.description)
        ?.toLowerCase()
        .includes(q)
    ) {
      bucketFor(item.group).descriptions.push(item);
    }
  }
  const exactRank = (item: SlashCommandItem) => item.command.toLowerCase() === `/${q}` ? 2 : item.command.toLowerCase() === `$${q}` ? 1 : 0;
  const groupRank = (bucket: { names: SlashCommandItem[] }) => Math.max(0, ...bucket.names.map(exactRank));
  return [...groups.values()].sort((a, b) => groupRank(b) - groupRank(a))
    .flatMap((bucket) => [...bucket.names].sort((a, b) => exactRank(b) - exactRank(a)).concat(bucket.descriptions));
}

export function filterCommandMenuItems(
  items: SlashCommandItem[],
  query: string,
): SlashCommandItem[] {
  const raw = query.trim().toLowerCase();
  if (!raw) return items;
  if (raw.startsWith("/")) {
    return items.filter((item) =>
      item.command.toLowerCase().startsWith(raw),
    );
  }
  return items.filter(
    (item) =>
      item.label.toLowerCase().includes(raw) ||
      (item.description?.toLowerCase().includes(raw) ?? false) ||
      item.command.toLowerCase().includes(raw),
  );
}

interface BuildModeCommandsArgs {
  activeMode: ChatMode;
  onActivate: (mode: ActivePillMode) => void;
  onDeactivate?: () => void;
}

export function buildModeCommands({
  activeMode,
  onActivate,
  onDeactivate,
}: BuildModeCommandsArgs): SlashCommandItem[] {
  const all: SlashCommandItem[] = [
    {
      id: "mode:plan",
      label: "Plan",
      description: "Plan and design before coding",
      command: "/plan",
      icon: ListTodo,
      group: "MODES",
      onSelect: () => onActivate("plan"),
    },
    {
      id: "mode:ask",
      label: "Ask",
      description: "Ask a question about the code",
      command: "/ask",
      icon: MessageCircleQuestion,
      group: "MODES",
      onSelect: () => onActivate("ask"),
    },
    {
      id: "mode:debug",
      label: "Debug",
      description: DEBUG_MODE_DESCRIPTION,
      command: "/debug",
      icon: Bug,
      group: "MODES",
      onSelect: () => onActivate("debug"),
    },
  ];
  if (activeMode !== "default" && onDeactivate) {
    all.push({
      id: "mode:default",
      label: "Default",
      description: "Back to normal build mode",
      command: "/default",
      icon: RotateCcw,
      group: "MODES",
      onSelect: onDeactivate,
    });
  }
  return all.filter((item) => item.id !== `mode:${activeMode}`);
}

interface BuildWorkflowCommandArgs {
  available: boolean;
}

export function buildWorkflowCommand({
  available,
}: BuildWorkflowCommandArgs): SlashCommandItem {
  return {
    id: "workflow",
    label: "Workflow",
    description: available
      ? "Run a task on parallel agents"
      : "Needs a local workspace on this device",
    command: "/workflow",
    icon: Workflow,
    group: "WORKFLOWS",
    disabled: !available,
    onSelect: () => {},
  };
}

interface BuildSideChatCommandArgs {
  supported: boolean;
  providerLabel: string;
}

export function buildSideChatCommand({
  supported,
  providerLabel,
}: BuildSideChatCommandArgs): SlashCommandItem {
  return {
    id: "btw",
    label: "Side question",
    description: supported
      ? "Ask without adding to this chat"
      : `Not available for ${providerLabel} yet`,
    searchDescription: "btw side chat question aside by the way",
    command: "/btw",
    icon: MessageCircleReply,
    group: "CHAT",
    disabled: !supported,
    onSelect: () => {},
  };
}

interface BuildModelCommandArgs {
  onOpen: () => void;
}

export function buildModelCommand({
  onOpen,
}: BuildModelCommandArgs): SlashCommandItem {
  return {
    id: "composer:model",
    label: "Model",
    description: "Switch the model for this thread",
    command: "/model",
    icon: Cpu,
    group: "SETTINGS",
    onSelect: onOpen,
  };
}

interface BuildProviderCommandsArgs {
  provider?: AgentChatProviderKind;
  /** Provider-native commands discovered live from the provider (e.g.
   *  Claude Code's `/compact`, `/init`, `/review`, custom
   *  `.claude/commands` entries). Never hardcoded. */
  commands: ProviderSlashCommand[];
  reservedNames: ReadonlySet<string>;
}

export function buildProviderCommands({
  commands,
  reservedNames,
  provider,
}: BuildProviderCommandsArgs): SlashCommandItem[] {
  return commands
    .filter((c) => !reservedNames.has(c.name.toLowerCase()))
    .map((c) => ({
      id: `provider-command:${c.name}`,
      label: c.name,
      description:
        c.description ||
        (c.argumentHint ? `/${c.name} ${c.argumentHint}` : "Provider command"),
      searchDescription: c.description,
      command: `/${c.name}`,
      argumentHint:
        c.argumentHint && subcommandsFor(c.name).length === 0
          ? c.argumentHint
          : undefined,
      icon: SquareSlash,
      identity: provider ? { provider, kind: "command" as const, label: `${sessionProviderLabel(provider)} command` } : undefined,
      group: "COMMANDS",
      onSelect: () => {},
    }));
}

export interface GoalPhrases {
  resume: string;
  clear: string;
}

export function buildGoalPhrases({
  commands,
  goalText,
}: {
  commands: readonly ProviderSlashCommand[];
  goalText: string;
}): GoalPhrases {
  const native = commands.some((c) => c.name.toLowerCase() === "goal");
  return {
    resume: native
      ? "/goal resume"
      : `Continue working toward this goal: ${goalText}`,
    clear: "/goal clear",
  };
}

export const MODE_CYCLE_ORDER: ChatMode[] = [
  "default",
  "plan",
  "ask",
  "debug",
];

export function nextModeInCycle(current: ChatMode): ChatMode {
  const idx = MODE_CYCLE_ORDER.indexOf(current);
  if (idx === -1) return "plan";
  return MODE_CYCLE_ORDER[(idx + 1) % MODE_CYCLE_ORDER.length] ?? "default";
}

export function groupSlashItems(
  items: SlashCommandItem[],
): Array<{ group: string; items: SlashCommandItem[] }> {
  const order: string[] = [];
  const map = new Map<string, SlashCommandItem[]>();
  for (const item of items) {
    if (!map.has(item.group)) {
      order.push(item.group);
      map.set(item.group, []);
    }
    map.get(item.group)!.push(item);
  }
  return order.map((group) => ({ group, items: map.get(group)! }));
}
