import type { Skill } from "@/tauri/commands";

import { skillTokenFor } from "./skill-tokens";

export type DraftCommandKind = "skill" | "provider";

export interface DraftCommandMatch {
  start: number;
  end: number;
  token: string;
  name: string;
  kind: DraftCommandKind;
  description: string;
  args: string;
  argumentHint: string;
}

export interface CommandRegistryEntry {
  name: string;
  kind: DraftCommandKind;
  description?: string;
  argumentHint?: string;
}

const LEADING_COMMAND_RE =
  /^\s*([/$])([A-Za-z0-9_.-]+(?::[A-Za-z0-9_.-]+)*)(?=[^A-Za-z0-9_.:/-]|$)/;

export function buildCommandRegistry(
  skills: readonly Skill[],
  providerCommands: readonly {
    name: string;
    description?: string;
    argumentHint?: string;
  }[],
): Map<string, CommandRegistryEntry> {
  const registry = new Map<string, CommandRegistryEntry>();
  for (const command of providerCommands) {
    registry.set(command.name.toLowerCase(), {
      name: command.name,
      kind: "provider",
      description: command.description,
      argumentHint: command.argumentHint,
    });
  }
  for (const skill of skills) {
    const token = skillTokenFor(skill, skills as Skill[]).slice(1);
    const entry: CommandRegistryEntry = { name: token, kind: "skill", description: skill.description ?? undefined };
    registry.set(`$${token.toLowerCase()}`, entry);
    if (!registry.has(token.toLowerCase())) registry.set(token.toLowerCase(), entry);
  }
  return registry;
}

export function parseLeadingCommand(
  text: string,
  registry: ReadonlyMap<string, CommandRegistryEntry>,
): DraftCommandMatch | null {
  const match = LEADING_COMMAND_RE.exec(text);
  if (!match) return null;
  const name = match[2];
  if (!name) return null;
  const entry = registry.get(match[1] === "$" ? `$${name.toLowerCase()}` : name.toLowerCase());
  if (!entry || (match[1] === "$" && entry.kind !== "skill")) return null;
  const end = match[0].length;
  const start = end - name.length - 1;
  return {
    start,
    end,
    token: `${match[1]}${name}`,
    name,
    kind: entry.kind,
    description: entry.description?.trim() ?? "",
    args: text.slice(end).trim(),
    argumentHint: entry.argumentHint?.trim() ?? "",
  };
}
