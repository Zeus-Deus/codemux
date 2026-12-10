import { describe, it, expect } from "vitest";
import type { ChatModelInfo, ProviderChatCapabilities } from "@/tauri/types";

import {
  planCapabilityCompatReset,
  planEffortChange,
  planModelChange,
  planPermissionModeChange,
  planSubmit,
} from "./chat-pane-plans";

const CLAUDE_CAPS: ProviderChatCapabilities = {
  models: [],
  effort_granularity: "per_session",
  effort_label_map: {},
  permission_modes: [
    {
      value: "default",
      label: "Supervised",
      description: "ask first",
      is_default: false,
    },
    {
      value: "acceptEdits",
      label: "Auto-accept edits",
      description: "auto edits",
      is_default: false,
    },
    {
      value: "bypassPermissions",
      label: "Full access",
      description: "no prompts",
      is_default: true,
    },
  ],
  default_permission_mode: "bypassPermissions",
  permission_granularity: "per_session",
};

const CODEX_CAPS: ProviderChatCapabilities = {
  models: [],
  effort_granularity: "per_turn",
  effort_label_map: {},
  permission_modes: [
    {
      value: "read-only",
      label: "Read only",
      description: "",
      is_default: false,
    },
    {
      value: "workspace-write",
      label: "Workspace write",
      description: "",
      is_default: false,
    },
    {
      value: "danger-full-access",
      label: "Full access",
      description: "",
      is_default: true,
    },
  ],
  default_permission_mode: "danger-full-access",
  permission_granularity: "per_session",
};

const EMPTY_PERM_CAPS: ProviderChatCapabilities = {
  models: [],
  effort_granularity: "per_turn",
  effort_label_map: {},
  permission_modes: [],
  default_permission_mode: null,
  permission_granularity: "per_turn",
};

const OPUS_4_7: ChatModelInfo = {
  id: "claude-opus-4-7",
  label: "Claude Opus 4.7",
  description: null,
  effort_levels: ["low", "medium", "high", "xhigh", "max"],
  default_effort: "xhigh",
  prompt_injected_effort_levels: ["ultrathink"],
  context_window_options: [
    { value: "200k", label: "200k", is_default: true },
    { value: "1m", label: "1M", is_default: false },
  ],
  supports_adaptive_thinking: true,
  supports_thinking_toggle: false,
  supports_fast_mode: false,
  supports_images: true,
  sub_provider: null,
  is_free: false,
};

const HAIKU: ChatModelInfo = {
  ...OPUS_4_7,
  id: "claude-haiku-4-5",
  effort_levels: [],
  default_effort: null,
  prompt_injected_effort_levels: [],
  context_window_options: [],
};

const GPT_54: ChatModelInfo = {
  id: "gpt-5.4",
  label: "GPT-5.4",
  description: null,
  effort_levels: ["low", "medium", "high", "xhigh"],
  default_effort: "medium",
  prompt_injected_effort_levels: [],
  context_window_options: [],
  supports_adaptive_thinking: false,
  supports_thinking_toggle: false,
  supports_fast_mode: false,
  supports_images: true,
  sub_provider: null,
  is_free: false,
};

// ─── planEffortChange ───

describe("planEffortChange", () => {
  it("returns null when model is null (capabilities unavailable)", () => {
    const plan = planEffortChange({
      nextEffort: "high",
      model: null,
      currentDraft: "hi",
      provider: "claude",
    });
    expect(plan).toBeNull();
  });

  it.each([
    {
      name: "ultrathink into an empty draft seeds the prefix",
      provider: "claude", model: OPUS_4_7, nextEffort: "ultrathink", draft: "",
      updateDraft: { kind: "prepend", nextDraft: "Ultrathink:\n" }, setEffort: null, restart: false,
    },
    {
      name: "ultrathink into a non-empty draft prepends the prefix",
      provider: "claude", model: OPUS_4_7, nextEffort: "ultrathink", draft: "Find the bug",
      updateDraft: { kind: "prepend", nextDraft: "Ultrathink:\nFind the bug" }, setEffort: null, restart: false,
    },
    {
      name: "ultrathink is idempotent when the prefix is already present",
      provider: "claude", model: OPUS_4_7, nextEffort: "ultrathink", draft: "Ultrathink:\nAlready set",
      updateDraft: { kind: "prepend", nextDraft: "Ultrathink:\nAlready set" }, setEffort: null, restart: false,
    },
    {
      name: "normal effort, draft has prefix → strip + set effort + restart (Claude)",
      provider: "claude", model: OPUS_4_7, nextEffort: "high", draft: "Ultrathink:\nWork harder",
      updateDraft: { kind: "strip", nextDraft: "Work harder" }, setEffort: "high", restart: true,
    },
    {
      name: "case-insensitive prefix strip",
      provider: "claude", model: OPUS_4_7, nextEffort: "low", draft: "ultrathink:   do stuff",
      updateDraft: { kind: "strip", nextDraft: "do stuff" }, setEffort: "low", restart: true,
    },
    {
      name: "normal effort, draft has no prefix → set effort + restart (Claude)",
      provider: "claude", model: OPUS_4_7, nextEffort: "xhigh", draft: "Regular prompt",
      updateDraft: null, setEffort: "xhigh", restart: true,
    },
    {
      name: "normal effort on Codex → set effort, NO restart (per-turn)",
      provider: "codex", model: GPT_54, nextEffort: "high", draft: "Do it",
      updateDraft: null, setEffort: "high", restart: false,
    },
    {
      name: "strip-and-set on Codex skips the restart",
      provider: "codex", model: GPT_54, nextEffort: "medium", draft: "Ultrathink:\nCodex ignores this",
      updateDraft: { kind: "strip", nextDraft: "Codex ignores this" }, setEffort: "medium", restart: false,
    },
  ] as const)("$name", ({ provider, model, nextEffort, draft, updateDraft, setEffort, restart }) => {
    const plan = planEffortChange({ nextEffort, model, currentDraft: draft, provider });
    expect(plan).toEqual(expect.objectContaining({ updateDraft, setEffort, restart }));
  });
});

// ─── planModelChange ───

describe("planModelChange", () => {
  it("returns undefined fields when new model is null", () => {
    const plan = planModelChange({
      newModel: null,
      currentEffort: "xhigh",
      currentContextWindow: "1m",
    });
    expect(plan).toEqual({
      resetEffort: undefined,
      resetContextWindow: undefined,
      resetServiceTier: undefined,
    });
  });

  it("leaves effort + contextWindow alone when both are compatible", () => {
    const plan = planModelChange({
      newModel: OPUS_4_7,
      currentEffort: "xhigh",
      currentContextWindow: "200k",
    });
    expect(plan.resetEffort).toBeUndefined();
    expect(plan.resetContextWindow).toBeUndefined();
  });

  it("resets effort to the new model's default when orphaned", () => {
    const plan = planModelChange({
      newModel: GPT_54,
      currentEffort: "ultrathink", // not in GPT-5.4's levels
      currentContextWindow: null,
    });
    expect(plan.resetEffort).toBe("medium"); // GPT-5.4 default
  });

  it("Claude → Haiku clears effort (Haiku has no effort levels)", () => {
    const plan = planModelChange({
      newModel: HAIKU,
      currentEffort: "xhigh",
      currentContextWindow: "1m",
    });
    expect(plan.resetEffort).toBeNull();
    expect(plan.resetContextWindow).toBeNull();
  });

  it("contextWindow falls back to the new model's default when orphaned", () => {
    const noCtxModel = { ...OPUS_4_7, context_window_options: [] };
    const plan = planModelChange({
      newModel: noCtxModel,
      currentEffort: "xhigh",
      currentContextWindow: "1m",
    });
    expect(plan.resetContextWindow).toBeNull();
  });

  it("keeps ultrathink effort through model switch when new model supports it", () => {
    const plan = planModelChange({
      newModel: OPUS_4_7, // supports ultrathink (prompt_injected)
      currentEffort: "ultrathink",
      currentContextWindow: null,
    });
    expect(plan.resetEffort).toBeUndefined();
  });

  it("turns fast mode off when the new model does not support it", () => {
    const plan = planModelChange({
      newModel: HAIKU,
      currentEffort: null,
      currentContextWindow: null,
      currentServiceTier: "fast",
    });
    expect(plan.resetServiceTier).toBe("default");
  });
});

// ─── planSubmit ───

describe("planSubmit", () => {
  it.each([
    { name: "Claude non-ultrathink passes text through unchanged", provider: "claude", effort: "high", rawText: "hello", text: "hello", effortOverride: null },
    { name: "Claude + ultrathink prepends the prefix (belt-and-braces)", provider: "claude", effort: "ultrathink", rawText: "investigate", text: "Ultrathink:\ninvestigate", effortOverride: null },
    { name: "Claude + ultrathink is idempotent when text already has the prefix", provider: "claude", effort: "ultrathink", rawText: "Ultrathink:\ninvestigate", text: "Ultrathink:\ninvestigate", effortOverride: null },
    { name: "Codex passes the effort as effort_override (per-turn)", provider: "codex", effort: "high", rawText: "build it", text: "build it", effortOverride: "high" },
    { name: "Codex with null effort passes null effort_override", provider: "codex", effort: null, rawText: "ship", text: "ship", effortOverride: null },
    { name: "Grok passes dynamically advertised effort per turn", provider: "grok", effort: "future-effort", rawText: "build it", text: "build it", effortOverride: "future-effort" },
    // Shouldn't happen in practice (Codex has no ultrathink), but the
    // submit plan should NOT mutate text for the Codex branch.
    { name: "Codex never prepends ultrathink even when effort is 'ultrathink'", provider: "codex", effort: "ultrathink", rawText: "hi", text: "hi", effortOverride: "ultrathink" },
  ] as const)("$name", ({ provider, effort, rawText, text, effortOverride }) => {
    const plan = planSubmit({ rawText, provider, effort });
    expect(plan.text).toBe(text);
    expect(plan.effortOverride).toBe(effortOverride);
  });
});

// ─── planPermissionModeChange ───

describe("planPermissionModeChange", () => {
  it("returns null when capabilities are unavailable", () => {
    const plan = planPermissionModeChange({
      nextMode: "default",
      capabilities: null,
    });
    expect(plan).toBeNull();
  });

  it("returns null when the mode isn't in the provider's table", () => {
    const plan = planPermissionModeChange({
      nextMode: "not-a-mode",
      capabilities: CLAUDE_CAPS,
    });
    expect(plan).toBeNull();
  });

  it("Claude PerSession → restart=true", () => {
    const plan = planPermissionModeChange({
      nextMode: "default",
      capabilities: CLAUDE_CAPS,
    });
    expect(plan).toEqual({
      setPermissionMode: "default",
      restart: true,
      applyLive: false,
    });
  });

  it("Codex PerSession (MVP wiring) → restart=true", () => {
    const plan = planPermissionModeChange({
      nextMode: "read-only",
      capabilities: CODEX_CAPS,
    });
    expect(plan).toEqual({
      setPermissionMode: "read-only",
      restart: true,
      applyLive: false,
    });
  });

  it("PerTurn provider skips the restart but must still apply the mode live", () => {
    // Cursor is the first provider with real permission modes AND
    // per-turn granularity. `restart: false` alone left the choice
    // stranded in the DB — every sendTurn call site passes
    // `permission_mode_override: null`, so nothing ever carried it to
    // the running session and the picker lied until the next restart.
    const perTurnCaps: ProviderChatCapabilities = {
      ...CODEX_CAPS,
      permission_granularity: "per_turn",
    };
    const plan = planPermissionModeChange({
      nextMode: "read-only",
      capabilities: perTurnCaps,
    });
    expect(plan).toEqual({
      setPermissionMode: "read-only",
      restart: false,
      applyLive: true,
    });
  });
});

// ─── planCapabilityCompatReset ───

describe("planCapabilityCompatReset", () => {
  it("returns undefined when capabilities are null (nothing to reset against)", () => {
    const plan = planCapabilityCompatReset({
      capabilities: null,
      currentPermissionMode: "default",
    });
    expect(plan.resetPermissionMode).toBeUndefined();
  });

  it("seeds the default when the slice has no permission mode yet", () => {
    const plan = planCapabilityCompatReset({
      capabilities: CLAUDE_CAPS,
      currentPermissionMode: null,
    });
    expect(plan.resetPermissionMode).toBe("bypassPermissions");
  });

  it("leaves a compatible value alone", () => {
    const plan = planCapabilityCompatReset({
      capabilities: CLAUDE_CAPS,
      currentPermissionMode: "acceptEdits",
    });
    expect(plan.resetPermissionMode).toBeUndefined();
  });

  it("resets an orphaned value to the new provider's default", () => {
    // Thread was on Claude's "acceptEdits", now switching to Codex —
    // that value isn't valid for Codex.
    const plan = planCapabilityCompatReset({
      capabilities: CODEX_CAPS,
      currentPermissionMode: "acceptEdits",
    });
    expect(plan.resetPermissionMode).toBe("danger-full-access");
  });

  it("resets to null when the new provider has no modes at all", () => {
    const plan = planCapabilityCompatReset({
      capabilities: EMPTY_PERM_CAPS,
      currentPermissionMode: "default",
    });
    expect(plan.resetPermissionMode).toBeNull();
  });
});
