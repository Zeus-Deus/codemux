export type LocalClientId = "claude-code" | "codex" | "hermes" | "other";

export interface LocalSetupRow {
  id: LocalClientId;
  label: string;
  command: string;
  copyLabel: string;
}

/** Characters a POSIX shell never splits or expands. */
const SHELL_SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;
const WINDOWS_PATH = /^(?:[A-Za-z]:[\\/]|\\\\)/;

export function shellArg(value: string): string {
  if (SHELL_SAFE.test(value)) return value;
  if (WINDOWS_PATH.test(value)) return `"${value}"`;
  return `'${value.split("'").join("'\\''")}'`;
}

export function localSetupCommands(executable: string): LocalSetupRow[] {
  const codemux = shellArg(executable);
  return [
    {
      id: "claude-code",
      label: "Claude Code",
      command: `claude mcp add --scope user codemux -- ${codemux} mcp --client claude-code`,
      copyLabel: "Copy Claude Code command",
    },
    {
      id: "codex",
      label: "Codex",
      command: `codex mcp add codemux -- ${codemux} mcp --client codex`,
      copyLabel: "Copy Codex command",
    },
    {
      id: "hermes",
      label: "Hermes",
      command: `hermes mcp add codemux --command ${codemux} --args mcp --client hermes --access supervised`,
      copyLabel: "Copy Hermes command",
    },
    {
      id: "other",
      label: "Other",
      command: `${codemux} mcp --client my-agent`,
      copyLabel: "Copy command",
    },
  ];
}

export function tailscaleServeCommand(port: number): string {
  return `tailscale serve --bg ${port}`;
}

export const MAX_TIMER_DELAY_MS = 2_147_483_647;

export function expiryTimerDelay(expiries: readonly string[], now: number): number | null {
  const soonest = Math.min(...expiries.map((value) => Date.parse(value)).filter(Number.isFinite));
  if (!Number.isFinite(soonest)) return null;
  return Math.min(MAX_TIMER_DELAY_MS, Math.max(0, soonest - now));
}
