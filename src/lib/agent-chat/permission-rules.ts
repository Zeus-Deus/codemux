import { isRecord } from "@/lib/is-record";

export type PermissionScope = "once" | "session" | "project" | "user";

export interface PermissionRuleSpec {
  toolName: string;
  ruleContent?: string;
}

export function buildPermissionUpdate(
  scope: PermissionScope,
  rule: PermissionRuleSpec,
): unknown[] | undefined {
  let destination: "session" | "localSettings" | "userSettings";
  switch (scope) {
    case "once":
      return undefined;
    case "session":
      destination = "session";
      break;
    case "project":
      destination = "localSettings";
      break;
    case "user":
      destination = "userSettings";
      break;
    default:
      return undefined;
  }

  return [
    {
      type: "addRules",
      rules: [
        {
          toolName: rule.toolName,
          ...(rule.ruleContent ? { ruleContent: rule.ruleContent } : {}),
        },
      ],
      behavior: "allow",
      destination,
    },
  ];
}

export function formatPermissionRule(rule: PermissionRuleSpec): string {
  return rule.ruleContent
    ? `${rule.toolName}(${rule.ruleContent})`
    : rule.toolName;
}

const SHELL_CONTROL = /[;&|<>`\n]|\$\(/;
const SUBCOMMAND = /^[a-z][a-z0-9-]*$/i;
const FILE_EDIT_TOOLS = new Set(["Edit", "MultiEdit", "Write", "NotebookEdit"]);
const ARBITRARY_CODE_PROGRAMS = new Set([
  "bash", "sh", "zsh", "fish", "dash", "ksh", "csh", "tcsh",
  "env", "sudo", "doas", "su", "xargs", "exec", "eval", "command",
  "builtin", "nohup", "nice", "ionice", "time", "timeout", "watch",
  "stdbuf", "setsid", "chroot", "unshare", "flock",
  "python", "python2", "python3", "node", "deno", "bun", "ruby", "perl",
  "php", "lua", "osascript", "pwsh", "powershell", "awk", "gawk",
  "npx", "bunx", "pipx", "uvx",
]);
/** Package-manager subcommands that fetch or run an arbitrary package
 *  (`npm exec`, `pnpm dlx`, `yarn dlx`, `bun x`), at any depth. `uv tool
 *  run`, the long form of `uvx`, is checked separately because `run`
 *  alone (`npm run build`) is safe for most programs; `COMMAND_RUNNERS`
 *  lists the exceptions. */
const ARBITRARY_CODE_SUBCOMMANDS = new Set(["exec", "dlx", "x"]);
/** Package managers with such a subcommand. A bare `Bash(npm:*)` rule,
 *  derived when a flag comes first (`npm --prefix app exec …`), would
 *  also allow it, so they need at least one subcommand word. */
const PACKAGE_MANAGERS = new Set(["npm", "pnpm", "yarn", "uv"]);
const COMMAND_RUNNERS = new Set(["uv", "poetry", "go"]);
const RULE_DELIMITERS = /[()]/;

/**
 * The narrowest useful rule for this call, or `null` when none can be
 * derived safely:
 *
 *   Bash      `npm run build --watch` → `Bash(npm run build:*)`
 *   Edit etc. `/repo/src/a.ts`        → `Edit(//repo/src/**)`
 *   Read      `/repo/src/a.ts`        → `Read(//repo/src/**)`
 *   WebFetch  `https://docs.rs/x`     → `WebFetch(domain:docs.rs)`
 *
 * Every file-editing tool is governed by `Edit` rules in Claude Code, so
 * Write and MultiEdit calls suggest an `Edit(...)` rule.
 */
export function suggestPermissionRule(
  toolName: string,
  input: unknown,
): PermissionRuleSpec | null {
  if (!isRecord(input)) return null;

  if (toolName === "Bash") {
    const command = input.command;
    if (typeof command !== "string") return null;
    const trimmed = command.trim();
    if (!trimmed || SHELL_CONTROL.test(trimmed)) return null;
    const [program, ...rest] = trimmed.split(/\s+/);
    if (!program || program.includes("=") || RULE_DELIMITERS.test(program)) {
      return null;
    }
    const base = program.slice(program.lastIndexOf("/") + 1);
    const family = base.replace(/[\d.]+$/, "");
    if (ARBITRARY_CODE_PROGRAMS.has(base) || ARBITRARY_CODE_PROGRAMS.has(family)) {
      return null;
    }
    const words = [program];
    for (const word of rest) {
      if (words.length === 3 || !SUBCOMMAND.test(word)) break;
      words.push(word);
    }
    const subcommands = words.slice(1);
    if (
      subcommands.some((word) => ARBITRARY_CODE_SUBCOMMANDS.has(word)) ||
      ((PACKAGE_MANAGERS.has(family) || COMMAND_RUNNERS.has(family)) &&
        subcommands.length === 0) ||
      (family === "uv" &&
        subcommands[0] === "tool" &&
        (subcommands.length < 2 || subcommands[1] === "run")) ||
      (COMMAND_RUNNERS.has(family) &&
        subcommands[0] === "run" &&
        (subcommands.length < 2 ||
          ARBITRARY_CODE_PROGRAMS.has(subcommands[1].replace(/\d+$/, ""))))
    ) {
      return null;
    }
    return { toolName: "Bash", ruleContent: `${words.join(" ")}:*` };
  }

  if (FILE_EDIT_TOOLS.has(toolName) || toolName === "Read") {
    const path = input.file_path ?? input.notebook_path;
    const dir = typeof path === "string" ? parentDirectory(path) : null;
    if (!dir || RULE_DELIMITERS.test(dir)) return null;
    return {
      toolName: toolName === "Read" ? "Read" : "Edit",
      ruleContent: `/${dir}/**`,
    };
  }

  if (toolName === "WebFetch" && typeof input.url === "string") {
    try {
      const host = new URL(input.url).hostname;
      return host ? { toolName, ruleContent: `domain:${host}` } : null;
    } catch {
      return null;
    }
  }

  return null;
}

/** Absolute POSIX parent directory, or `null` for relative and Windows
 *  paths, whose rule syntax this does not attempt. */
function parentDirectory(path: string): string | null {
  if (!path.startsWith("/")) return null;
  const cut = path.lastIndexOf("/");
  return cut > 0 ? path.slice(0, cut) : null;
}
