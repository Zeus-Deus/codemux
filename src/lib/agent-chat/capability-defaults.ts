import {
  selectCapabilities,
  selectModel,
  useProviderCapabilities,
} from "@/stores/provider-capabilities-store";
import type { AgentChatProviderKind } from "@/tauri/types";

const FALLBACK_DEFAULT_MODEL_BY_PROVIDER: Record<AgentChatProviderKind, string | null> = {
  // The CLI's own `default` alias: it launches whatever the installed
  // Claude Code currently recommends, and `selectModel` resolves it to the
  // roster's leading row once capabilities hydrate. A concrete id here goes
  // stale with every model release and silently pins drafts to it.
  claude: "default",
  codex: "gpt-5.4",
  cursor: "default",
  grok: "default",
  antigravity: "default",
  hermes: "profile_default",
  acp: null,
  opencode: "anthropic/claude-sonnet-4-6",
};

const CLAUDE_MODEL_ID =
  /^claude-([a-z]+)-(\d+)(?:-(\d{1,2}))?(?:-\d{8})?(?:\[[^\]]+\])?$/;

export function fallbackModelLabel(modelId: string): string {
  if (modelId === "default") return "Default";
  const claude = CLAUDE_MODEL_ID.exec(modelId);
  if (claude) {
    const [, family, major, minor] = claude;
    const version = minor ? `${major}.${minor}` : major;
    return `Claude ${family.charAt(0).toUpperCase()}${family.slice(1)} ${version}`;
  }
  return modelId;
}

/**
 * Provider-native permission defaults used before the asynchronous
 * capabilities harvest completes. Permission-mode values are provider
 * protocol identifiers, not shared UI enums: Claude's Full access value is
 * `bypassPermissions`, while Codex expects `danger-full-access`.
 *
 * OpenCode intentionally stays null because it has no chat-side permission
 * picker. Once capabilities are available their advertised
 * `default_permission_mode` is authoritative over this bootstrap table.
 */
const FALLBACK_DEFAULT_PERMISSION_MODE_BY_PROVIDER: Record<
  AgentChatProviderKind,
  string | null
> = {
  claude: "bypassPermissions",
  codex: "danger-full-access",
  cursor: "agent",
  grok: "agent",
  antigravity: "agent",
  hermes: null,
  acp: null,
  opencode: null,
};

export const NON_INTERACTIVE_CLI_PROVIDERS: ReadonlyArray<AgentChatProviderKind> =
  ["claude", "codex", "opencode"];

/**
 * Whether a provider's outstanding approval / input requests can still be
 * answered after the live Codemux session is gone (app restart, pane
 * teardown, session adoption).
 *
 * Mirrors `AgentProvider::pending_requests_survive_session_restart` in
 * `src-tauri/src/agent_provider/provider.rs`. Claude and Codex keep their
 * callbacks inside the sidecar / app-server process, so a rebuilt session
 * can never deliver an old answer. OpenCode holds permissions in its
 * external HTTP server and its adapter opts in, so `respond_to_request`
 * re-adopts the server session and delivers the reply.
 *
 * This is a protocol fact, not a harvested capability — it is a static
 * table rather than a `provider-capabilities-store` read so the pure
 * hydrate path can consult it without an extra IPC round-trip.
 */
const REQUESTS_SURVIVE_SESSION_RESTART_BY_PROVIDER: Record<
  AgentChatProviderKind,
  boolean
> = {
  claude: false,
  codex: false,
  cursor: false,
  grok: false,
  antigravity: false,
  hermes: false,
  acp: false,
  opencode: true,
};

export function providerRequestsSurviveSessionRestart(
  provider: AgentChatProviderKind | null | undefined,
): boolean {
  if (!provider) return false;
  return REQUESTS_SURVIVE_SESSION_RESTART_BY_PROVIDER[provider] ?? false;
}

/** Synchronous accessor for the provider's default model id.
 *
 * Reads `provider-capabilities-store.getState()` (safe outside React —
 * the store is a Zustand singleton). Returns the first model in the
 * capability payload, or the hardcoded fallback if capabilities aren't
 * hydrated yet. */
export function defaultModelId(provider: AgentChatProviderKind): string | null {
  const caps = selectCapabilities(
    useProviderCapabilities.getState(),
    provider,
  );
  return caps?.models[0]?.id ?? FALLBACK_DEFAULT_MODEL_BY_PROVIDER[provider];
}

export function defaultPermissionModeForProvider(
  provider: AgentChatProviderKind,
): string | null {
  const caps = selectCapabilities(
    useProviderCapabilities.getState(),
    provider,
  );
  return (
    caps?.default_permission_mode ??
    FALLBACK_DEFAULT_PERMISSION_MODE_BY_PROVIDER[provider]
  );
}

export function modelsForProvider(
  provider: AgentChatProviderKind,
): Array<{ id: string; label: string; description: string | null }> {
  const caps = selectCapabilities(
    useProviderCapabilities.getState(),
    provider,
  );
  return (
    caps?.models.map((m) => ({
      id: m.id,
      label: m.label,
      description: m.description,
    })) ?? []
  );
}

export function modelLabel(
  provider: AgentChatProviderKind,
  modelId: string,
): string {
  const caps = selectCapabilities(
    useProviderCapabilities.getState(),
    provider,
  );
  return selectModel(caps, modelId)?.label ?? fallbackModelLabel(modelId);
}

export interface CapabilityDefaults {
  model: string | null;
  effort: string | null;
  contextWindow: string | null;
  permissionMode: string | null;
}

/** Derive the full set of default session-config values for a given
 *  provider + model. Used by `makeDraft` in `chat-draft-store` so
 *  drafts start fully-configured — no null `effort` / `contextWindow`
 *  to trip up the pickers that gate on those fields.
 *
 *  Capability-driven: `effort` picks the model's `default_effort`,
 *  `contextWindow` picks the option flagged `is_default` (or the first
 *  option when none is flagged). `permissionMode` defaults to the
 *  provider's own native default via `defaultPermissionModeForProvider`
 *  (`bypassPermissions` for Claude, `danger-full-access` for Codex, and
 *  null for OpenCode), covering the brief pre-hydration window without
 *  applying one provider's value to another.
 *
 *  Returns safe null-fallbacks when capabilities aren't hydrated — the
 *  slice setters accept null, so the draft still writes a valid shape.
 */
export function capabilityDefaults(
  provider: AgentChatProviderKind,
  modelId: string | null,
): CapabilityDefaults {
  const caps = selectCapabilities(
    useProviderCapabilities.getState(),
    provider,
  );
  const model = caps?.models.find((m) => m.id === modelId);
  const defaultContextWindow =
    model?.context_window_options.find((o) => o.is_default)?.value ??
    model?.context_window_options[0]?.value ??
    null;
  return {
    model: modelId,
    effort: model?.default_effort ?? null,
    contextWindow: defaultContextWindow,
    permissionMode: defaultPermissionModeForProvider(provider),
  };
}
