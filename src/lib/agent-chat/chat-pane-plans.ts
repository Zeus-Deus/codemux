/**
 * Pure planning functions extracted from `AgentChatPane`.
 *
 * Each `plan*` function takes a snapshot of the state that drives a
 * decision and returns a data-only description of what should happen.
 * The component interprets the plan by calling store actions / Tauri
 * commands. Separating the decision from the effect makes the logic
 * unit-testable without mounting the component or mocking a stack of
 * hooks.
 */

import type {
  AgentChatProviderKind,
  ChatModelInfo,
  ProviderChatCapabilities,
} from "@/tauri/types";

import { resolveServiceTier } from "./model-resolution";
import {
  resolveContextWindow,
  resolveEffort,
} from "./model-resolution";
import {
  applyClaudePromptEffortPrefix,
  ULTRATHINK_PROMPT_PREFIX,
} from "./ultrathink";

export interface EffortChangePlan {
  updateDraft:
    | { kind: "prepend"; nextDraft: string }
    | { kind: "strip"; nextDraft: string }
    | null;
  setEffort: string | null;
  restart: boolean;
}

export interface PlanEffortChangeInput {
  nextEffort: string;
  model: ChatModelInfo | null;
  currentDraft: string;
  provider: AgentChatProviderKind;
}

function hasLeadingUltrathinkPrefix(text: string): boolean {
  return /^Ultrathink:\s*/i.test(text);
}

export function planEffortChange(
  input: PlanEffortChangeInput,
): EffortChangePlan | null {
  const { nextEffort, model, currentDraft, provider } = input;
  if (!model) return null;

  if (model.prompt_injected_effort_levels.includes(nextEffort)) {
    const prepended = applyClaudePromptEffortPrefix(
      currentDraft,
      "ultrathink",
    );
    const nextDraft = prepended.length > 0 ? prepended : ULTRATHINK_PROMPT_PREFIX;
    return {
      updateDraft: { kind: "prepend", nextDraft },
      setEffort: null,
      restart: false,
    };
  }

  const stripIfPresent = hasLeadingUltrathinkPrefix(currentDraft)
    ? currentDraft.replace(/^Ultrathink:\s*/i, "")
    : null;

  return {
    updateDraft:
      stripIfPresent !== null
        ? { kind: "strip", nextDraft: stripIfPresent }
        : null,
    setEffort: nextEffort,
    restart: provider === "claude",
  };
}

/**
 * Compatibility-reset plan when the user switches models. `undefined`
 * means "do not touch the field"; `null` means "clear it"; a string
 * means "set it to this value". A field is only present when the
 * current value is invalid for the new model.
 */
export interface ModelChangePlan {
  resetEffort: string | null | undefined;
  resetContextWindow: string | null | undefined;
  resetServiceTier: string | undefined;
}

export interface PlanModelChangeInput {
  newModel: ChatModelInfo | null;
  currentEffort: string | null;
  currentContextWindow: string | null;
  currentServiceTier?: string;
}

export function planModelChange(
  input: PlanModelChangeInput,
): ModelChangePlan {
  const { newModel, currentEffort, currentContextWindow } = input;
  if (!newModel) {
    return {
      resetEffort: undefined,
      resetContextWindow: undefined,
      resetServiceTier: undefined,
    };
  }
  const resolvedEffort = resolveEffort(newModel, currentEffort);
  const resolvedCtx = resolveContextWindow(newModel, currentContextWindow);
  const resolvedTier = resolveServiceTier(newModel, input.currentServiceTier);
  return {
    resetEffort:
      resolvedEffort !== currentEffort ? resolvedEffort : undefined,
    resetContextWindow:
      resolvedCtx !== currentContextWindow ? resolvedCtx : undefined,
    resetServiceTier:
      resolvedTier !== (input.currentServiceTier ?? "default")
        ? resolvedTier
        : undefined,
  };
}

export interface SubmitPlan {
  text: string;
  effortOverride: string | null;
}

export interface PlanSubmitInput {
  rawText: string;
  provider: AgentChatProviderKind;
  effort: string | null;
}

export function planSubmit(input: PlanSubmitInput): SubmitPlan {
  const { rawText, provider, effort } = input;
  const text =
    provider === "claude" && effort === "ultrathink"
      ? applyClaudePromptEffortPrefix(rawText, "ultrathink")
      : rawText;
  return {
    text,
    effortOverride:
      provider === "codex" ||
      provider === "cursor" ||
      provider === "grok" ||
      provider === "antigravity"
        ? effort
        : null,
  };
}

export interface PermissionModeChangePlan {
  setPermissionMode: string;
  restart: boolean;
  applyLive: boolean;
}

export interface PlanPermissionModeChangeInput {
  nextMode: string;
  capabilities: ProviderChatCapabilities | null;
}

export function planPermissionModeChange(
  input: PlanPermissionModeChangeInput,
): PermissionModeChangePlan | null {
  const { nextMode, capabilities } = input;
  if (!capabilities) return null;
  const supported = capabilities.permission_modes.some(
    (m) => m.value === nextMode,
  );
  if (!supported) return null;
  const restart = capabilities.permission_granularity === "per_session";
  return {
    setPermissionMode: nextMode,
    restart,
    applyLive: !restart,
  };
}

/**
 * Compatibility-reset plan when the provider changes (or its
 * capabilities snapshot arrives late). If the thread's current
 * `permissionMode` isn't in the new provider's `permission_modes`,
 * reset to the provider's default; otherwise leave alone.
 *
 * `undefined` means "do not touch"; a string means "write this".
 */
export interface CapabilityCompatResetPlan {
  resetPermissionMode: string | null | undefined;
}

export function planCapabilityCompatReset(input: {
  capabilities: ProviderChatCapabilities | null;
  currentPermissionMode: string | null;
}): CapabilityCompatResetPlan {
  const { capabilities, currentPermissionMode } = input;
  if (!capabilities) return { resetPermissionMode: undefined };
  const current = currentPermissionMode ?? null;
  if (!current) {
    if (capabilities.default_permission_mode) {
      return { resetPermissionMode: capabilities.default_permission_mode };
    }
    return { resetPermissionMode: undefined };
  }
  const stillValid = capabilities.permission_modes.some(
    (m) => m.value === current,
  );
  if (stillValid) return { resetPermissionMode: undefined };
  return {
    resetPermissionMode: capabilities.default_permission_mode ?? null,
  };
}
