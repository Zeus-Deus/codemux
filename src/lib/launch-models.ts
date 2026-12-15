import type { AgentChatProviderKind } from "@/tauri/types";

/**
 * Launch-time model-selection helpers for the New Workspace dialog.
 *
 * The dialog launches a CLI agent preset. This module decides which
 * agent family a preset belongs to and where its model list comes from,
 * so the model pill lights up automatically for any preset that runs an
 * already-modeled CLI. Mirrors the Rust `agent_capability` module —
 * detection here only drives the UI; the Rust side owns flag injection.
 */

export type LaunchFamily = "claude" | "codex" | "opencode" | "gemini";

export function detectLaunchFamily(
  command: string | undefined | null,
): LaunchFamily | null {
  if (!command) return null;
  for (const tok of command.trim().split(/\s+/)) {
    if (!tok) continue;
    if (!tok.startsWith("-") && tok.includes("=")) continue;
    const base = tok.split(/[/\\]/).pop() ?? tok;
    switch (base) {
      case "claude":
        return "claude";
      case "codex":
        return "codex";
      case "opencode":
        return "opencode";
      case "gemini":
        return "gemini";
      default:
        return null;
    }
  }
  return null;
}

export function familyToProviderKind(
  family: LaunchFamily,
): AgentChatProviderKind | null {
  switch (family) {
    case "claude":
      return "claude";
    case "codex":
      return "codex";
    case "opencode":
      return "opencode";
    case "gemini":
      return null;
  }
}

export interface ReasoningOption {
  value: string;
  label: string;
}

export const REASONING_FLAG_FAMILIES: ReadonlySet<LaunchFamily> = new Set([
  "claude",
  "codex",
]);

export interface LaunchModel {
  id: string;
  label: string;
  subProvider?: string | null;
}

export const GEMINI_MODELS: LaunchModel[] = [
  { id: "gemini-2.5-pro", label: "Gemini 2.5 Pro" },
  { id: "gemini-2.5-flash", label: "Gemini 2.5 Flash" },
];

export function parseBakedModel(
  command: string | undefined | null,
): string | null {
  if (!command) return null;
  const tokens = command.trim().split(/\s+/);
  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok === "--model" || tok === "-m") {
      return tokens[i + 1] ?? null;
    }
    if (tok.startsWith("--model=")) {
      return tok.slice("--model=".length) || null;
    }
  }
  return null;
}

export const MODEL_SEARCH_THRESHOLD = 10;
