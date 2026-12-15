import type { Skill, SkillProvider, SkillScope } from "@/tauri/commands";

const PROVIDER_LABEL: Record<SkillProvider, string> = {
  claude: "Claude",
  codex: "Codex",
  opencode: "OpenCode",
  codemux: "Codemux",
};

const SCOPE_LABEL: Partial<Record<SkillScope, string>> = {
  project: "Project",
  managed: "Managed",
  admin: "Admin",
  system: "System",
};

export function skillSourceLabel(skill: Skill): string {
  if (skill.scope === "plugin") return "Plugin";
  const scope = SCOPE_LABEL[skill.scope];
  const provider = PROVIDER_LABEL[skill.provider];
  return scope ? `${provider} · ${scope}` : provider;
}

export function skillSourceLabels(skills: Skill[]): string[] {
  return [...new Set(skills.map(skillSourceLabel))];
}

export interface SkillVersion {
  copies: Skill[];
}

export interface SkillEntry {
  name: string;
  versions: SkillVersion[];
}

function hasContent(skill: Skill): boolean {
  return skill.readable !== false && skill.body.trim() !== "";
}

function sameDefinition(a: Skill, b: Skill): boolean {
  if (a.filePath !== "" && a.filePath === b.filePath) return true;
  return (
    hasContent(a) &&
    hasContent(b) &&
    a.body === b.body &&
    a.description === b.description &&
    JSON.stringify(a.rawFrontmatter) === JSON.stringify(b.rawFrontmatter)
  );
}

export function groupSkillsForSettings(skills: Skill[]): SkillEntry[] {
  const byName = new Map<string, SkillVersion[]>();
  for (const skill of skills) {
    let versions = byName.get(skill.name);
    if (!versions) {
      versions = [];
      byName.set(skill.name, versions);
    }
    const version = versions.find((candidate) =>
      candidate.copies.some((copy) => sameDefinition(copy, skill)),
    );
    if (!version) {
      versions.push({ copies: [skill] });
      continue;
    }
    const duplicate = version.copies.some(
      (copy) =>
        copy.id === skill.id &&
        copy.provider === skill.provider &&
        copy.scope === skill.scope,
    );
    if (!duplicate) version.copies.push(skill);
  }
  return [...byName.entries()]
    .map(([name, versions]) => ({ name, versions }))
    .sort((a, b) => a.name.toLowerCase().localeCompare(b.name.toLowerCase()));
}

export function dedupeSkillsByName(skills: Skill[]): Skill[] {
  const seen = new Set<string>();
  const out: Skill[] = [];
  for (const skill of skills) {
    if (seen.has(skill.name)) continue;
    seen.add(skill.name);
    out.push(skill);
  }
  return out;
}
