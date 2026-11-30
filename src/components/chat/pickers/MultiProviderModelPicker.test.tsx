/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render as rtlRender, screen, waitFor, within } from "@testing-library/react";
import type { ReactElement } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import userEvent from "@testing-library/user-event";

// Intent-driven discovery starts only after the popover opens. Keep requests
// pending so tests can continue to exercise their explicitly seeded loading,
// capability, and error states without reaching a real Tauri runtime.
vi.mock("@/tauri/commands", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/tauri/commands")>()),
  listChatProviderCapabilities: vi.fn(() => new Promise(() => {})),
  agentChatProviderHealth: vi.fn(async (provider) => ({
    provider,
    status: "ready",
    installed: true,
    message: null,
    version: null,
  })),
}));
vi.mock("@/tauri/custom-acp", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/tauri/custom-acp")>()),
  acpAgents: vi.fn(() => new Promise(() => {})),
}));

import type {
  ChatModelInfo,
  ProviderChatCapabilities,
} from "@/tauri/types";
import { useProviderCapabilities } from "@/stores/provider-capabilities-store";
import {
  emptyHealthSlot,
  useProviderHealth,
} from "@/stores/provider-health-store";
import { usePickerFavorites } from "@/stores/picker-favorites-store";
import { useCustomAcp } from "@/stores/custom-acp-store";
import { useSettingsStore } from "@/stores/settings-store";
import { useAgentChatStore } from "@/stores/agent-chat-store";

import { MultiProviderModelPicker } from "./MultiProviderModelPicker";
import type { ReasoningControls } from "./reasoning-strip";

// The app mounts one TooltipProvider at the root; tests supply it the same way.
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TooltipProvider });

// ── Fixtures ───────────────────────────────────────────────────────

function makeModel(overrides: Partial<ChatModelInfo>): ChatModelInfo {
  return {
    id: "model-x",
    label: "Model X",
    description: null,
    effort_levels: [],
    default_effort: null,
    prompt_injected_effort_levels: [],
    context_window_options: [],
    supports_adaptive_thinking: false,
    supports_thinking_toggle: false,
    supports_fast_mode: false,
    supports_images: false,
    sub_provider: null,
    is_free: false,
    ...overrides,
  };
}

function makeCaps(models: ChatModelInfo[]): ProviderChatCapabilities {
  return {
    models,
    effort_granularity: "per_session",
    effort_label_map: {},
    permission_modes: [],
    default_permission_mode: null,
    permission_granularity: "per_session",
  };
}

const CLAUDE_CAPS = makeCaps([
  // Opus carries the resolved-version + blurb the backend now serves
  // for Claude rows; Haiku keeps `description: null` so we still cover
  // the unchanged (subtitle == driver label) rendering.
  makeModel({
    id: "claude-opus-4-7",
    label: "Claude Opus 4.7",
    description: "Opus 4.8 with 1M context · Best for everyday, complex tasks",
  }),
  makeModel({ id: "claude-haiku-4-5", label: "Claude Haiku 4.5" }),
]);

const CODEX_CAPS = makeCaps([
  makeModel({ id: "gpt-5.4", label: "GPT-5.4 (Codex)" }),
  makeModel({ id: "gpt-5.4-mini", label: "GPT-5.4 Mini" }),
  makeModel({ id: "gpt-5.3-codex", label: "GPT-5.3 Codex" }),
  makeModel({ id: "codex-mini-latest", label: "codex-mini-latest" }),
]);

const CURSOR_CAPS = makeCaps([
  makeModel({ id: "auto", label: "Cursor Auto" }),
  makeModel({ id: "cursor-fast", label: "Cursor Fast" }),
]);

const GROK_CAPS = makeCaps([
  makeModel({ id: "default", label: "Grok default" }),
]);

const originalHealthRefresh = useProviderHealth.getState().refresh;
const originalCapabilitiesRefresh = useProviderCapabilities.getState().refresh;

function resetHealthStore() {
  useProviderHealth.setState({
    refresh: originalHealthRefresh,
    slots: {
      claude: emptyHealthSlot(),
      codex: emptyHealthSlot(),
      cursor: emptyHealthSlot(),
      grok: emptyHealthSlot(), antigravity: emptyHealthSlot(),
      hermes: emptyHealthSlot(),
      acp: emptyHealthSlot(),
      opencode: emptyHealthSlot(),
    },
  });
}

const OPENCODE_CAPS = makeCaps([
  makeModel({
    id: "openai/gpt-5",
    label: "GPT-5",
    sub_provider: "openai",
  }),
  makeModel({
    id: "anthropic/claude-sonnet-4-6",
    label: "Claude Sonnet 4.6",
    sub_provider: "anthropic",
  }),
  makeModel({
    id: "openrouter/x-ai/grok-2",
    label: "Grok 2",
    sub_provider: "openrouter",
  }),
]);

function seedStore(opts: {
  claude?: ProviderChatCapabilities | null;
  codex?: ProviderChatCapabilities | null;
  cursor?: ProviderChatCapabilities | null;
  grok?: ProviderChatCapabilities | null;
  opencode?: ProviderChatCapabilities | null;
  claudeError?: string | null;
  codexError?: string | null;
  cursorError?: string | null;
  grokError?: string | null;
  opencodeError?: string | null;
} = {}) {
  useProviderCapabilities.setState({
    claude: opts.claude ?? null,
    codex: opts.codex ?? null,
    cursor: opts.cursor ?? null,
    grok: opts.grok ?? null,
    opencode: opts.opencode ?? null,
    claudeError: opts.claudeError ?? null,
    codexError: opts.codexError ?? null,
    cursorError: opts.cursorError ?? null,
    grokError: opts.grokError ?? null,
    opencodeError: opts.opencodeError ?? null,
  });
}

beforeEach(() => {
  useSettingsStore.setState({ settings: {} });
  resetHealthStore();
  seedStore({
    claude: CLAUDE_CAPS,
    codex: CODEX_CAPS,
    cursor: CURSOR_CAPS,
    grok: GROK_CAPS,
    opencode: OPENCODE_CAPS,
  });
  useProviderCapabilities.setState({ refresh: originalCapabilitiesRefresh });
  // Clear any favorites from a previous test so the search-boost
  // assertions start from a known sort order.
  localStorage.clear();
  usePickerFavorites.setState({ favorites: [] });
  useCustomAcp.setState({ agents: null, bindings: {} });
});

afterEach(() => {
  cleanup();
  useSettingsStore.setState({ settings: {} });
  resetHealthStore();
  localStorage.clear();
  usePickerFavorites.setState({ favorites: [] });
});

// ── Helpers ────────────────────────────────────────────────────────

type Props = Parameters<typeof MultiProviderModelPicker>[0];

function renderPicker(overrides: Partial<Props> = {}) {
  const onProviderModelChange = vi.fn();
  const utils = render(
    <MultiProviderModelPicker
      provider="claude"
      model="claude-opus-4-7"
      onProviderModelChange={onProviderModelChange}
      {...overrides}
    />,
  );
  return { ...utils, onProviderModelChange };
}

async function openPicker(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId("multi-provider-model-picker-trigger"));
  // Wait for the popover content to mount.
  await screen.findByPlaceholderText("Search every provider's models…");
}

/** Focus opens the trigger's tooltip at once (hover waits out a delay);
 *  its accessible copy carries the full one-line text. */
function triggerTooltip() {
  fireEvent.focus(screen.getByTestId("multi-provider-model-picker-trigger"));
  return screen.getByRole("tooltip");
}

// ── Tests ──────────────────────────────────────────────────────────

describe("MultiProviderModelPicker — trigger", () => {
  it("shows the active model label when capabilities are loaded", () => {
    renderPicker({ provider: "claude", model: "claude-opus-4-7" });
    expect(screen.getByTestId("multi-provider-model-picker-trigger"))
      .toHaveTextContent("Claude Opus 4.7");
  });

  it("keeps the OpenCode sub_provider in a hover reveal beside the model name", () => {
    renderPicker({ provider: "opencode", model: "openai/gpt-5" });
    const reveal = screen.getByTestId("multi-provider-model-picker-reveal");
    expect(reveal).toHaveTextContent(/^openai·$/);
    // Collapsed until the pill is hovered or focused.
    expect(reveal).toHaveClass("w-0", "opacity-0");
    expect(screen.getByTestId("multi-provider-model-picker-trigger"))
      .toHaveTextContent(/GPT-5$/);
  });

  it("drops the reveal when the composer narrows to leaf labels", () => {
    renderPicker({ provider: "opencode", model: "openai/gpt-5", leafLabel: true });
    expect(screen.queryByTestId("multi-provider-model-picker-reveal")).toBeNull();
  });

  it("has no reveal when the model has no sub_provider", () => {
    renderPicker({ provider: "claude", model: "claude-opus-4-7" });
    expect(screen.queryByTestId("multi-provider-model-picker-reveal")).toBeNull();
  });

  it("names the OpenCode sub_provider in the icon-only tooltip", () => {
    renderPicker({ provider: "opencode", model: "openai/gpt-5", iconOnly: true });
    expect(triggerTooltip()).toHaveTextContent(/^GPT-5 · via openai/);
  });

  it("opens no tooltip when the pill has a reveal", () => {
    renderPicker({ provider: "opencode", model: "openai/gpt-5" });
    fireEvent.focus(screen.getByTestId("multi-provider-model-picker-trigger"));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("reveals beside a neighbour only when the row's gap can absorb it", () => {
    // Beside the access chip the reveal grows in flow (never over the
    // chip), so it needs room in the row's flexible gap; without it the
    // tooltip names the model instead.
    const row = (gapWidth: number) => (
      <div style={{ display: "flex" }}>
        <div>
          <MultiProviderModelPicker
            provider="opencode"
            model="openai/gpt-5"
            onProviderModelChange={vi.fn()}
          />
          <button type="button">Full access</button>
        </div>
        <div
          data-testid="gap"
          style={{ flexGrow: 1 }}
          ref={(el) => {
            if (el) el.getBoundingClientRect = () => ({ width: gapWidth }) as DOMRect;
          }}
        />
      </div>
    );
    const { rerender } = render(row(20));
    const trigger = screen.getByTestId("multi-provider-model-picker-trigger");
    // The footprint-keeping overlay is for a pill alone in its row only.
    expect(trigger.className).not.toMatch(/(^|\s)(?!only:)[\w:-]*-m[lr]-\(--model-reveal-w\)/);
    fireEvent.focus(trigger);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    expect(screen.getByTestId("multi-provider-model-picker-reveal").className)
      .not.toContain("group-focus-visible/model:w-(--model-reveal-w)");

    rerender(row(400));
    fireEvent.blur(trigger);
    fireEvent.focus(trigger);
    expect(screen.queryByRole("tooltip")).toBeNull();
    expect(screen.getByTestId("multi-provider-model-picker-reveal"))
      .toHaveClass("group-focus-visible/model:w-(--model-reveal-w)");
  });

  it("reveals in the context row without a tooltip", () => {
    renderPicker({ provider: "opencode", model: "openai/gpt-5", placement: "context-row" });
    expect(screen.getByTestId("multi-provider-model-picker-reveal")).toHaveTextContent(/^openai·$/);
    fireEvent.focus(screen.getByTestId("multi-provider-model-picker-trigger"));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("falls back to 'Loading…' when caps + model are absent", () => {
    seedStore({ claude: null, codex: null, opencode: null });
    renderPicker({ provider: "claude", model: null });
    expect(screen.getByTestId("multi-provider-model-picker-trigger"))
      .toHaveTextContent("Loading…");
  });

  it("names the provider's default model when none is chosen", () => {
    // The session starts on the catalog's leading model, so the pill
    // names it rather than reading as a required step.
    renderPicker({ provider: "codex", model: null });
    const trigger = screen.getByTestId("multi-provider-model-picker-trigger");
    expect(trigger).toHaveTextContent("GPT-5.4 (Codex)");
    expect(trigger).not.toHaveTextContent("Select model");
  });

  it("names its dialog and search field for what they choose", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    const popup = screen.getByRole("dialog", { name: "Choose model" });
    expect(popup).toBeInTheDocument();
    // A short window caps the popup and lets it scroll, so the effort and
    // speed strip under the lists is never cut off.
    expect(popup.className).toContain("max-h-(--radix-popover-content-available-height)");
    expect(popup.className).toContain("overflow-y-auto");
    expect(screen.getByRole("combobox", { name: "Search models" })).toBeInTheDocument();
  });

  it("names an unlisted Claude id instead of showing it raw", () => {
    renderPicker({ provider: "claude", model: "claude-opus-4-8" });
    expect(screen.getByTestId("multi-provider-model-picker-trigger"))
      .toHaveTextContent("Claude Opus 4.8");
  });

  it("falls back to the raw model id when it has no readable form", () => {
    renderPicker({ provider: "claude", model: "mystery-model" });
    expect(screen.getByTestId("multi-provider-model-picker-trigger"))
      .toHaveTextContent("mystery-model");
  });

  it("reads the default alias as Default before the roster loads", () => {
    seedStore({ claude: null, codex: null, opencode: null });
    renderPicker({ provider: "claude", model: "default" });
    expect(screen.getByTestId("multi-provider-model-picker-trigger"))
      .toHaveTextContent("Default");
  });

  it("resolves a dangling stored 'default' id to the first roster model", () => {
    // Persisted drafts/threads from before the backend folded the
    // "default" alias row out of the roster still carry that id. When
    // the alias is absent, models[0] is the concrete model it resolved
    // to — the trigger must show that model's label (and description
    // tooltip), not the raw "default" string.
    renderPicker({ provider: "claude", model: "default" });
    const trigger = screen.getByTestId("multi-provider-model-picker-trigger");
    expect(trigger).toHaveTextContent("Claude Opus 4.7");
    expect(trigger).not.toHaveTextContent("default");
    cleanup();
    renderPicker({ provider: "claude", model: "default", iconOnly: true });
    expect(triggerTooltip()).toHaveTextContent(
      "Claude Opus 4.7 · Opus 4.8 with 1M context · Best for everyday, complex tasks",
    );
  });

  it("does not open when disabled", async () => {
    const user = userEvent.setup();
    renderPicker({ disabled: true });
    await user.click(screen.getByTestId("multi-provider-model-picker-trigger"));
    expect(
      screen.queryByPlaceholderText("Search every provider's models…"),
    ).not.toBeInTheDocument();
  });
});

describe("MultiProviderModelPicker — effort, speed and context", () => {
  const REASONING_MODEL: ChatModelInfo = {
    id: "claude-opus-4-7",
    label: "Claude Opus 4.7",
    description: null,
    effort_levels: ["low", "medium", "high"],
    default_effort: "medium",
    prompt_injected_effort_levels: [],
    context_window_options: [
      { value: "200k", label: "200k", is_default: false },
      { value: "1m", label: "1M", is_default: true },
    ],
    supports_adaptive_thinking: true,
    supports_thinking_toggle: false,
    supports_fast_mode: true,
    supports_images: true,
    sub_provider: null,
    is_free: false,
  };

  function reasoning(overrides: Partial<ReasoningControls> = {}): ReasoningControls {
    return {
      model: REASONING_MODEL,
      effortValue: "high",
      contextWindowValue: null,
      labelMap: { low: "Low", medium: "Medium", high: "High" },
      ultrathinkInBodyText: false,
      serviceTier: "default",
      onEffortChange: vi.fn(),
      onContextWindowChange: vi.fn(),
      onServiceTierChange: vi.fn(),
      ...overrides,
    };
  }

  it("names the effort and context beside the model on the trigger", () => {
    renderPicker({ reasoning: reasoning() });
    expect(screen.getByTestId("model-picker-reasoning-label")).toHaveTextContent("High · 1M");
    expect(screen.getByTestId("multi-provider-model-picker-trigger")).toHaveAccessibleName(
      /effort High, context 1M, speed Standard/,
    );
  });

  it("drops the effort from the trigger on the narrow ladder step", () => {
    renderPicker({ reasoning: reasoning({ hideInTrigger: true }) });
    expect(screen.queryByTestId("model-picker-reasoning-label")).toBeNull();
  });

  it("sets effort, speed and context from one strip without closing", async () => {
    const user = userEvent.setup();
    const controls = reasoning();
    renderPicker({ reasoning: controls });
    await openPicker(user);
    const strip = screen.getByTestId("reasoning-strip");
    const effort = within(strip).getByRole("group", { name: "Effort" });
    expect(within(effort).getByRole("radio", { name: "High" })).toHaveAttribute("aria-checked", "true");
    await user.click(within(effort).getByRole("radio", { name: "Low" }));
    expect(controls.onEffortChange).toHaveBeenCalledWith("low");
    await user.click(
      within(within(strip).getByRole("group", { name: "Speed" })).getByRole("radio", { name: /Fast/ }),
    );
    expect(controls.onServiceTierChange).toHaveBeenCalledWith("fast");
    await user.click(
      within(within(strip).getByRole("group", { name: "Context window" })).getByRole("radio", { name: "200k" }),
    );
    expect(controls.onContextWindowChange).toHaveBeenCalledWith("200k");
    // Still open: the three are set together.
    expect(screen.getByTestId("reasoning-strip")).toBeInTheDocument();
  });

  it("locks effort while the prompt says ultrathink, and says why", async () => {
    const user = userEvent.setup();
    renderPicker({ reasoning: reasoning({ ultrathinkInBodyText: true }) });
    await openPicker(user);
    const effort = screen.getByRole("group", { name: "Effort" });
    for (const radio of within(effort).getAllByRole("radio")) expect(radio).toBeDisabled();
    expect(screen.getByText(/Remove it to change effort/)).toBeInTheDocument();
  });

  it("shows no strip for a model with nothing to choose", async () => {
    const user = userEvent.setup();
    renderPicker({
      reasoning: reasoning({
        model: {
          ...REASONING_MODEL,
          effort_levels: [],
          default_effort: null,
          context_window_options: [],
          supports_fast_mode: false,
        },
      }),
    });
    await openPicker(user);
    expect(screen.queryByTestId("reasoning-strip")).toBeNull();
    expect(screen.queryByTestId("model-picker-reasoning-label")).toBeNull();
  });
});

describe("MultiProviderModelPicker — model descriptions", () => {
  it("appends the description to the row subtitle after the driver label", async () => {
    const user = userEvent.setup();
    renderPicker({ provider: "claude", model: "claude-opus-4-7" });
    await openPicker(user);

    const rows = screen.getAllByTestId("multi-provider-model-row");
    const opusRow = rows.find((r) =>
      r.textContent?.includes("Claude Opus 4.7"),
    );
    expect(opusRow).toBeDefined();
    // The row's quiet detail is the description on the same line; the
    // full line, led by the driver label, is the row's tooltip.
    expect(
      within(opusRow!).getByTestId("multi-provider-model-row-detail"),
    ).toHaveTextContent("Opus 4.8 with 1M context · Best for everyday, complex tasks");
    expect(opusRow!).toHaveAttribute(
      "title",
      "Claude · Opus 4.8 with 1M context · Best for everyday, complex tasks",
    );
  });

  it("leaves the subtitle as the driver label when description is null", async () => {
    const user = userEvent.setup();
    renderPicker({ provider: "claude", model: "claude-opus-4-7" });
    await openPicker(user);

    const rows = screen.getAllByTestId("multi-provider-model-row");
    const haikuRow = rows.find((r) =>
      r.textContent?.includes("Claude Haiku 4.5"),
    );
    expect(haikuRow).toBeDefined();
    expect(
      within(haikuRow!).getByTestId("multi-provider-model-row-detail"),
    ).toHaveTextContent("");
    expect(haikuRow!).toHaveAttribute("title", "Claude");
  });

  it("surfaces the active model's description in the icon-only tooltip", () => {
    renderPicker({ provider: "claude", model: "claude-opus-4-7", iconOnly: true });
    expect(triggerTooltip()).toHaveTextContent(
      "Claude Opus 4.7 · Opus 4.8 with 1M context · Best for everyday, complex tasks",
    );
  });

  it("keeps the trigger's open state while focus is in the picker", async () => {
    const user = userEvent.setup();
    renderPicker({ provider: "opencode", model: "openai/gpt-5" });
    await openPicker(user);
    expect(screen.getByPlaceholderText("Search every provider's models…")).toHaveFocus();
    // The reveal and open styling key on the popover's `data-state`; the
    // tooltip around the same button must not overwrite it.
    expect(screen.getByTestId("multi-provider-model-picker-trigger"))
      .toHaveAttribute("data-state", "open");
  });

  it("keeps the trigger tooltip closed while the picker is open", async () => {
    const user = userEvent.setup();
    renderPicker({ iconOnly: true });
    await openPicker(user);
    fireEvent.focus(screen.getByTestId("multi-provider-model-picker-trigger"));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("trigger tooltip is just the label when the active model has no description", () => {
    renderPicker({ provider: "claude", model: "claude-haiku-4-5", iconOnly: true });
    expect(triggerTooltip()).toHaveTextContent(/^Claude Haiku 4\.5$/);
  });
});

describe("MultiProviderModelPicker — provider rail", () => {
  it("renders all five providers in the rail", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    expect(screen.getByTestId("provider-rail-claude")).toBeInTheDocument();
    expect(screen.getByTestId("provider-rail-codex")).toBeInTheDocument();
    expect(screen.getByTestId("provider-rail-cursor")).toBeInTheDocument();
    expect(screen.getByTestId("provider-rail-grok")).toBeInTheDocument();
    expect(screen.getByTestId("provider-rail-opencode")).toBeInTheDocument();
  });

  it("says a started chat carries its context to another provider", async () => {
    const user = userEvent.setup();
    useAgentChatStore.setState({
      threads: {
        started: { inputDraft: "", messages: [{ kind: "user_message", id: "u1", seq: 1, text: "Fix it" }] },
      } as unknown as ReturnType<typeof useAgentChatStore.getState>["threads"],
    });
    renderPicker({ hermesThreadId: "started" });
    await openPicker(user);
    expect(screen.queryByTestId("provider-switch-hint")).not.toBeInTheDocument();
    await user.click(screen.getByTestId("provider-rail-codex"));
    expect(screen.getByTestId("provider-switch-hint")).toHaveTextContent(
      "Continues this chat in Codex. The conversation so far carries over.",
    );
    useAgentChatStore.setState({ threads: {} });
  });

  it("names how a provider signs in in its rail tooltip", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    // Seeded after opening, so the picker's own health refresh cannot
    // replace it.
    act(() => {
      useProviderHealth.setState((state) => ({
        slots: {
          ...state.slots,
          claude: {
            ...emptyHealthSlot(),
            report: {
              provider: "claude",
              status: "ready",
              installed: true,
              message: null,
              version: "1.0.0",
              auth_label: "Custom endpoint · gateway.example.com",
            },
          },
        },
      }));
    });
    fireEvent.focus(screen.getByTestId("provider-rail-claude"));
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Custom endpoint · gateway.example.com",
    );
  });

  it("shows no switch note before a chat has started", async () => {
    const user = userEvent.setup();
    renderPicker({ hermesThreadId: "fresh" });
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-codex"));
    expect(screen.queryByTestId("provider-switch-hint")).not.toBeInTheDocument();
  });

  it("hides custom agents until one is configured", async () => {
    const user = userEvent.setup();
    useCustomAcp.setState({ agents: [] });
    renderPicker();
    await openPicker(user);
    expect(screen.queryByTestId(/^provider-rail-acp/)).not.toBeInTheDocument();
  });

  it("lists each enabled custom agent as its own rail entry", async () => {
    const user = userEvent.setup();
    const acpAgent = { executable: "agent", args: [], environment: {}, auth_method: null, revision: "1" };
    useCustomAcp.setState({
      agents: [
        { ...acpAgent, id: "a1", name: "Agent One", enabled: true },
        { ...acpAgent, id: "a2", name: "Agent Two", enabled: true },
        { ...acpAgent, id: "off", name: "Disabled", enabled: false },
      ],
    });
    renderPicker();
    await openPicker(user);
    expect(screen.getByTestId("provider-rail-acp-a1")).toHaveAccessibleName("Agent One");
    expect(screen.getByTestId("provider-rail-acp-a2")).toHaveAccessibleName("Agent Two");
    expect(screen.queryByTestId("provider-rail-acp-off")).not.toBeInTheDocument();
    // Each agent adds an entry, so the rail must scroll inside the fixed-height popup.
    expect(screen.getByTestId("multi-provider-rail")).toHaveClass("min-h-0", "overflow-y-auto");
    await user.click(screen.getByTestId("provider-rail-acp-a2"));
    expect(screen.getByTestId("custom-acp-models")).toHaveTextContent("Agent Two");
  });

  it.each(["claude", "acp"] as const)("preserves the current %s provider while hiding disabled choices", async (provider) => {
    const user = userEvent.setup();
    useSettingsStore.setState({ settings: { "providers.disabled": "claude,codex,acp" } });
    useCustomAcp.setState({
      agents: [{ id: "a1", name: "Agent One", executable: "agent", args: [], environment: {}, auth_method: null, revision: "1", enabled: true }],
      selections: { draft: "a1" },
    });
    renderPicker({ provider, hermesThreadId: "draft" });
    await user.click(screen.getByTestId("multi-provider-model-picker-trigger"));
    await screen.findByTestId("multi-provider-rail");

    expect(screen.queryByTestId("provider-rail-codex")).not.toBeInTheDocument();
    if (provider === "acp") {
      expect(screen.getByTestId("provider-rail-acp-a1")).toHaveAccessibleName("Agent One");
      expect(screen.queryByTestId("provider-rail-claude")).not.toBeInTheDocument();
    } else {
      expect(screen.getByTestId("provider-rail-claude")).toBeInTheDocument();
      expect(screen.queryByTestId("provider-rail-acp-a1")).not.toBeInTheDocument();
    }
  });

  it("marks the active provider as selected", async () => {
    const user = userEvent.setup();
    renderPicker({ provider: "codex", model: "gpt-5.4" });
    await openPicker(user);
    expect(screen.getByTestId("provider-rail-codex")).toHaveAttribute(
      "data-selected",
      "true",
    );
    expect(
      screen.getByTestId("provider-rail-claude").getAttribute("data-selected"),
    ).toBeNull();
  });

  it("clicking a rail entry filters the model list", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);

    // Sanity: Claude is selected, Claude models present, Codex models absent.
    // Use `getAllByText` because the trigger label also reads "Claude
    // Opus 4.7"; we scope to model rows by `data-testid`.
    const initialRows = screen.getAllByTestId("multi-provider-model-row");
    expect(
      initialRows.some((r) => r.textContent?.includes("Claude Opus 4.7")),
    ).toBe(true);
    expect(
      initialRows.some((r) => r.textContent?.includes("GPT-5.4")),
    ).toBe(false);

    await user.click(screen.getByTestId("provider-rail-codex"));

    // After switch: Codex models present, Claude gone.
    await waitFor(() => {
      const rows = screen.getAllByTestId("multi-provider-model-row");
      expect(rows.some((r) => r.textContent?.includes("GPT-5.4 (Codex)"))).toBe(
        true,
      );
      expect(
        rows.some((r) => r.textContent?.includes("Claude Opus 4.7")),
      ).toBe(false);
    });
  });

  it("rail icon is dimmed and tooltip flags 'Not installed' when OpenCode is missing", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: CODEX_CAPS,
      opencode: null,
      opencodeError: "opencode_not_installed",
    });
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);

    const opencodeBtn = screen.getByTestId("provider-rail-opencode");
    // Visual cue: `data-unavailable="true"` is the test-stable hook
    // for the dimmed-icon styling. The Tailwind opacity-40 class is
    // applied via the same gate.
    expect(opencodeBtn).toHaveAttribute("data-unavailable", "true");

    // Sanity: Claude & Codex rail icons stay un-dimmed.
    expect(
      screen
        .getByTestId("provider-rail-claude")
        .getAttribute("data-unavailable"),
    ).toBeNull();
    expect(
      screen
        .getByTestId("provider-rail-codex")
        .getAttribute("data-unavailable"),
    ).toBeNull();

    // The rail entry is still clickable so the user can see the
    // empty-state install hint.
    await user.click(opencodeBtn);
    expect(
      await screen.findByText("OpenCode not detected on your system"),
    ).toBeInTheDocument();
  });

  it("rail icon is dimmed when Codex returns a prefixed not_authenticated error", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: null,
      opencode: OPENCODE_CAPS,
      codexError: "codex_not_authenticated: Run `codex login` and try again.",
    });
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);

    const codexBtn = screen.getByTestId("provider-rail-codex");
    // The harvest returns a prefixed string with a colon + hint; the
    // rail must still recognise the prefix and dim the icon (the old
    // implementation only special-cased the bare `opencode_not_installed`
    // token and let Codex fall through to a no-op).
    expect(codexBtn).toHaveAttribute("data-unavailable", "true");
  });

  it("OpenCode rail shows federated rows with sub_provider subtitles", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-opencode"));

    // Each OpenCode row names its upstream in its detail, and its tooltip
    // reads "OpenCode · {sub_provider}".
    await waitFor(() => {
      const titles = screen
        .getAllByTestId("multi-provider-model-row")
        .map((row) => row.getAttribute("title") ?? "");
      for (const sub of ["openai", "anthropic", "openrouter"]) {
        expect(titles.some((title) => title.startsWith(`OpenCode · ${sub}`))).toBe(true);
      }
    });
    expect(
      screen
        .getAllByTestId("multi-provider-model-row-detail")
        .some((detail) => detail.textContent?.startsWith("openrouter")),
    ).toBe(true);
  });
});

describe("MultiProviderModelPicker — search", () => {
  it("focuses the search box on open so typing filters without a click", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);

    // The provider rail's buttons precede the input in the DOM, so a
    // default first-tabbable autofocus would land on the rail — the
    // open-autofocus handler must aim at the input itself.
    const input = screen.getByPlaceholderText("Search every provider's models…");
    expect(input).toHaveFocus();

    // Deliberately NO click — keystrokes go wherever focus already is.
    await user.keyboard("gpt");
    expect(input).toHaveValue("gpt");
    await waitFor(() => {
      const rows = screen.getAllByTestId("multi-provider-model-row");
      expect(rows.some((r) => r.textContent?.includes("GPT-5.4 (Codex)"))).toBe(
        true,
      );
      expect(
        rows.some((r) => r.textContent?.includes("Claude Opus 4.7")),
      ).toBe(false);
    });
  });

  it("filtering by query collapses provider grouping into a flat list", async () => {
    const user = userEvent.setup();
    renderPicker({ provider: "claude" });
    await openPicker(user);

    await user.type(
      screen.getByPlaceholderText("Search every provider's models…"),
      "gpt",
    );

    // Codex AND OpenCode/openai-namespaced models should now appear,
    // even though we're on the Claude rail. Scope to row testid so
    // the trigger's label can't shadow the assertion.
    await waitFor(() => {
      const rows = screen.getAllByTestId("multi-provider-model-row");
      expect(rows.some((r) => r.textContent?.includes("GPT-5.4 (Codex)"))).toBe(
        true,
      );
      // GPT-5 (the OpenCode federated model) should also surface.
      expect(rows.some((r) => r.textContent?.match(/\bGPT-5\b/))).toBe(true);
      // Claude rows should be filtered out (they don't match "gpt").
      expect(
        rows.some((r) => r.textContent?.includes("Claude Opus 4.7")),
      ).toBe(false);
    });
  });

  it("matches on label, id, and sub_provider", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);

    // Match by sub_provider name only — "openrouter" lives in
    // sub_provider, not in the label or id.
    await user.type(
      screen.getByPlaceholderText("Search every provider's models…"),
      "openrouter",
    );
    await waitFor(() => {
      const rows = screen.getAllByTestId("multi-provider-model-row");
      expect(
        rows.some((r) => r.getAttribute("title")?.startsWith("OpenCode · openrouter")),
      ).toBe(true);
      expect(
        rows.some((r) => r.textContent?.includes("Claude Opus 4.7")),
      ).toBe(false);
    });
  });

  it("renders a no-match empty state when the query matches nothing", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);

    await user.type(
      screen.getByPlaceholderText("Search every provider's models…"),
      "nonexistent-zzz",
    );

    expect(
      await screen.findByText(/No models match/i),
    ).toBeInTheDocument();
    expect(screen.getByText('"nonexistent-zzz"')).toBeInTheDocument();
  });
});

describe("MultiProviderModelPicker — empty + error states", () => {
  it("uses live Grok health for sign-in guidance and force-retries on rail selection", async () => {
    const refresh = vi.fn().mockResolvedValue(undefined);
    const refreshCapabilities = vi.fn().mockResolvedValue(undefined);
    seedStore({ claude: CLAUDE_CAPS, codex: CODEX_CAPS, grok: null });
    useProviderCapabilities.setState({ refresh: refreshCapabilities });
    useProviderHealth.setState((state) => ({
      refresh,
      slots: {
        ...state.slots,
        grok: {
          ...emptyHealthSlot(),
          report: {
            provider: "grok",
            status: "error",
            installed: true,
            message:
              "Grok CLI is not authenticated. Run `grok login --device-auth`.",
            version: "1.0.4",
          },
        },
      },
    }));
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-grok"));

    expect(await screen.findByText("Grok is not signed in")).toBeInTheDocument();
    expect(refresh).toHaveBeenCalledWith("grok", { force: true });
    expect(refreshCapabilities).toHaveBeenCalledWith("grok");
  });

  it("keeps harvested Grok models visible when the health probe is failing", async () => {
    // Every failed send force-re-probes health, so a transient probe error
    // must not blank the rail — the running session's own model is in there.
    useProviderHealth.setState((state) => ({
      slots: {
        ...state.slots,
        grok: {
          ...emptyHealthSlot(),
          report: {
            provider: "grok",
            status: "error",
            installed: true,
            message:
              "Grok CLI is installed but its ACP server failed to initialize. (timed out)",
            version: "1.0.4",
          },
        },
      },
    }));
    const user = userEvent.setup();
    renderPicker({ provider: "grok", model: "default" });
    await openPicker(user);

    const rows = await screen.findAllByTestId("multi-provider-model-row");
    expect(rows).toHaveLength(1);
    expect(rows[0]).toHaveTextContent("Grok default");
  });

  it("clears a stale Grok discovery error immediately after recovery", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: CODEX_CAPS,
      grok: null,
      grokError: "grok_not_authenticated: cached token expired",
    });
    let finishHealthRefresh!: () => void;
    const refreshHealth = vi.fn(
      () =>
        new Promise<null>((resolve) => {
          finishHealthRefresh = () => resolve(null);
        }),
    );
    // Opening the picker is itself an intent to discover, so the store
    // harvests once before the click. That first harvest still can't reach
    // the signed-out CLI; the rail click is the recovery that succeeds.
    let grokHarvests = 0;
    const refreshCapabilities = vi
      .fn()
      .mockImplementation(async (harvested: string) => {
        if (harvested !== "grok") return;
        grokHarvests += 1;
        if (grokHarvests < 2) return;
        useProviderCapabilities.setState({
          grok: GROK_CAPS,
          grokError: null,
        });
      });
    useProviderHealth.setState({ refresh: refreshHealth });
    useProviderCapabilities.setState({ refresh: refreshCapabilities });

    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-grok"));

    expect(await screen.findByText("Grok is not signed in")).toBeInTheDocument();
    finishHealthRefresh();
    await waitFor(() => expect(grokHarvests).toBe(2));
    expect(await screen.findByText("Grok default")).toBeInTheDocument();
    expect(screen.queryByText("Grok is not signed in")).not.toBeInTheDocument();
  });

  it("shows Grok sign-in guidance for a live discovery auth error", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: CODEX_CAPS,
      grok: null,
      grokError: "grok_not_authenticated: cached token expired",
    });
    useProviderCapabilities.setState({
      refresh: vi.fn().mockResolvedValue(undefined),
    });
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-grok"));

    expect(await screen.findByText("Grok is not signed in")).toBeInTheDocument();
    expect(screen.getByText("cached token expired")).toBeInTheDocument();
  });

  it("shows 'OpenCode not detected' when opencode_not_installed", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: CODEX_CAPS,
      opencode: null,
      opencodeError: "opencode_not_installed",
    });
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-opencode"));

    expect(
      await screen.findByText("OpenCode not detected on your system"),
    ).toBeInTheDocument();
  });

  it("shows generic harvest failure for other OpenCode errors", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: CODEX_CAPS,
      opencode: null,
      opencodeError: "ready_timeout_after_10000ms",
    });
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-opencode"));

    expect(
      await screen.findByText(/OpenCode harvest failed/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText("ready_timeout_after_10000ms"),
    ).toBeInTheDocument();
  });

  it("shows 'No connected providers' when OpenCode loaded with zero models", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: CODEX_CAPS,
      opencode: makeCaps([]),
    });
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-opencode"));

    expect(
      await screen.findByText("No connected providers"),
    ).toBeInTheDocument();
    expect(screen.getByText("opencode auth login")).toBeInTheDocument();
  });

  it("shows skeletons when the rail provider's caps are still null", async () => {
    seedStore({
      claude: null,
      codex: CODEX_CAPS,
      opencode: OPENCODE_CAPS,
    });
    const user = userEvent.setup();
    renderPicker({ provider: "claude", model: null });
    await openPicker(user);

    expect(
      screen.getByTestId("multi-provider-loading-claude"),
    ).toBeInTheDocument();
  });

  it("shows 'Codex not detected' when codex_not_installed", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: null,
      opencode: OPENCODE_CAPS,
      codexError:
        "codex_not_installed: Install Codex CLI from https://github.com/openai/codex and ensure `codex` is on PATH.",
    });
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-codex"));

    expect(
      await screen.findByText("Codex not detected on your system"),
    ).toBeInTheDocument();
  });

  it("shows 'Codex is not signed in' when codex_not_authenticated", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: null,
      opencode: OPENCODE_CAPS,
      codexError:
        "codex_not_authenticated: Run `codex login` and try again.",
    });
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-codex"));

    expect(
      await screen.findByText("Codex is not signed in"),
    ).toBeInTheDocument();
    // Hint surfaces the actual command the user has to run.
    expect(screen.getByText("codex login")).toBeInTheDocument();
  });

  it("shows generic 'Codex harvest failed' for codex_harvest_failed", async () => {
    seedStore({
      claude: CLAUDE_CAPS,
      codex: null,
      opencode: OPENCODE_CAPS,
      codexError: "codex_harvest_failed: spawn failed: ENOENT",
    });
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-codex"));

    expect(
      await screen.findByText(/Codex harvest failed/i),
    ).toBeInTheDocument();
    expect(
      screen.getByText("spawn failed: ENOENT"),
    ).toBeInTheDocument();
  });
});

describe("MultiProviderModelPicker — selection", () => {
  it("selecting a model in the same provider fires the change handler", async () => {
    const user = userEvent.setup();
    const { onProviderModelChange } = renderPicker({
      provider: "claude",
      model: "claude-opus-4-7",
    });
    await openPicker(user);

    await user.click(screen.getByText("Claude Haiku 4.5"));

    expect(onProviderModelChange).toHaveBeenCalledWith(
      "claude",
      "claude-haiku-4-5",
    );
  });

  it("selecting a model in a different provider fires both kind+model", async () => {
    const user = userEvent.setup();
    const { onProviderModelChange } = renderPicker({
      provider: "claude",
      model: "claude-opus-4-7",
    });
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-codex"));

    await user.click(await screen.findByText("GPT-5.4 (Codex)"));

    expect(onProviderModelChange).toHaveBeenCalledWith("codex", "gpt-5.4");
  });

  it("selecting a model closes the popover", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);

    await user.click(screen.getByText("Claude Haiku 4.5"));

    await waitFor(() => {
      expect(
        screen.queryByPlaceholderText("Search every provider's models…"),
      ).not.toBeInTheDocument();
    });
  });

  it("highlights the first roster row when the stored id is a dangling 'default'", async () => {
    // Same alias-fold scenario as the trigger test: the active-row
    // comparison must run against the RESOLVED id, so the row for
    // models[0] carries data-active instead of nothing highlighting.
    const user = userEvent.setup();
    renderPicker({ provider: "claude", model: "default" });
    await openPicker(user);

    const rows = screen.getAllByTestId("multi-provider-model-row");
    const activeRows = rows.filter(
      (r) => r.getAttribute("data-active") === "true",
    );
    expect(activeRows).toHaveLength(1);
    expect(activeRows[0]?.textContent).toContain("Claude Opus 4.7");
  });

  it("does not highlight any row for a genuinely unknown stored id", async () => {
    // The resolution fallback is scoped to the literal "default"
    // alias — an unknown id must not silently claim models[0].
    const user = userEvent.setup();
    renderPicker({ provider: "claude", model: "claude-future-9000" });
    await openPicker(user);

    const rows = screen.getAllByTestId("multi-provider-model-row");
    expect(
      rows.filter((r) => r.getAttribute("data-active") === "true"),
    ).toHaveLength(0);
  });

  it("selecting an OpenCode federated model passes the namespaced slug", async () => {
    const user = userEvent.setup();
    const { onProviderModelChange } = renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-opencode"));

    await user.click(await screen.findByText("Grok 2"));

    expect(onProviderModelChange).toHaveBeenCalledWith(
      "opencode",
      "openrouter/x-ai/grok-2",
    );
  });
});

// ── Stage 6 — favorites ────────────────────────────────────────────

describe("MultiProviderModelPicker — favorites", () => {
  it("renders a star toggle on every model row", async () => {
    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);

    const stars = screen.getAllByTestId("model-row-favorite-toggle");
    // CLAUDE_CAPS has 2 models; only Claude is on the rail by
    // default. Score-boost search expansion is exercised separately.
    expect(stars.length).toBe(CLAUDE_CAPS.models.length);
  });

  it("favorited rows render with the star filled (data-favorite)", async () => {
    const user = userEvent.setup();
    // Pre-seed one favorite so the picker opens already populated.
    usePickerFavorites
      .getState()
      .toggle("claude", "claude-opus-4-7");
    renderPicker();
    await openPicker(user);

    const stars = screen.getAllByTestId("model-row-favorite-toggle");
    const filled = stars.filter(
      (s) => s.getAttribute("data-favorite") === "true",
    );
    const empty = stars.filter(
      (s) => s.getAttribute("data-favorite") !== "true",
    );
    expect(filled).toHaveLength(1);
    expect(empty.length).toBeGreaterThanOrEqual(1);
  });

  it("clicking a star toggles favorite state without selecting the row", async () => {
    const user = userEvent.setup();
    const { onProviderModelChange } = renderPicker({
      provider: "claude",
      model: "claude-opus-4-7",
    });
    await openPicker(user);

    // Click the star on the *non-active* row (Haiku) so we can
    // confirm the click didn't trigger a selection.
    const rows = screen.getAllByTestId("multi-provider-model-row");
    const haikuRow = rows.find((r) =>
      r.textContent?.includes("Claude Haiku 4.5"),
    );
    expect(haikuRow).toBeDefined();
    const haikuStar = haikuRow!.querySelector(
      '[data-testid="model-row-favorite-toggle"]',
    ) as HTMLElement | null;
    expect(haikuStar).not.toBeNull();

    await user.click(haikuStar!);

    expect(
      usePickerFavorites.getState().isFavorite("claude", "claude-haiku-4-5"),
    ).toBe(true);
    // The selection handler must NOT have fired.
    expect(onProviderModelChange).not.toHaveBeenCalled();
    // Picker must still be open (selection would have closed it).
    expect(
      screen.getByPlaceholderText("Search every provider's models…"),
    ).toBeInTheDocument();
  });

  it("favorited models bubble to the top of the rail's model list", async () => {
    const user = userEvent.setup();
    // Favorite the SECOND row (Haiku) so its insertion-order spot is
    // the bottom; the favorites sort must lift it above Opus.
    usePickerFavorites
      .getState()
      .toggle("claude", "claude-haiku-4-5");
    renderPicker();
    await openPicker(user);

    const rows = screen.getAllByTestId("multi-provider-model-row");
    expect(rows[0]?.textContent).toContain("Claude Haiku 4.5");
    expect(rows[1]?.textContent).toContain("Claude Opus 4.7");
  });

  it("favorites bubble to the top of search results across providers", async () => {
    const user = userEvent.setup();
    // Cross-provider favorites: a Codex one + an OpenCode one. A
    // generic search ("5") matches all of {GPT-5.4, GPT-5.4 Mini,
    // GPT-5.3 Codex, GPT-5, Sonnet 4.6, Haiku 4.5}; the favorites
    // must surface ABOVE the non-favorites.
    usePickerFavorites.getState().toggle("codex", "gpt-5.3-codex");
    usePickerFavorites.getState().toggle("opencode", "openai/gpt-5");
    renderPicker();
    await openPicker(user);

    await user.type(screen.getByPlaceholderText("Search every provider's models…"), "5");

    await waitFor(() => {
      const rows = screen.getAllByTestId("multi-provider-model-row");
      const order = rows.map((r) => r.textContent ?? "");
      // First two rows should be the favorites — order between them
      // is undefined (insertion order, not provider rail order), so
      // assert membership not exact slot.
      const top2 = order.slice(0, 2).join("|");
      expect(top2).toMatch(/GPT-5.3 Codex|GPT-5\b/);
      expect(top2.match(/GPT-5\b/)).not.toBeNull();
      expect(top2.match(/GPT-5.3 Codex/)).not.toBeNull();
      // A non-favorite that also matches the query must come AFTER
      // both favorites. Haiku 4.5 matches the "5" query and is not
      // favorited; pin it as a non-favorite floor.
      const haikuIdx = order.findIndex((t) =>
        t.includes("Claude Haiku 4.5"),
      );
      if (haikuIdx >= 0) {
        expect(haikuIdx).toBeGreaterThan(1);
      }
    });
  });

  it("unfavoriting flips the star empty and re-sorts", async () => {
    const user = userEvent.setup();
    usePickerFavorites
      .getState()
      .toggle("claude", "claude-haiku-4-5");
    renderPicker();
    await openPicker(user);

    // Initial state: Haiku at top.
    let rows = screen.getAllByTestId("multi-provider-model-row");
    expect(rows[0]?.textContent).toContain("Claude Haiku 4.5");

    // Click the star on the (now-favorited) top row.
    const haikuStar = rows[0]!.querySelector(
      '[data-testid="model-row-favorite-toggle"]',
    ) as HTMLElement;
    await user.click(haikuStar);

    // Sort should rerun: Opus moves to top, Haiku to bottom.
    await waitFor(() => {
      rows = screen.getAllByTestId("multi-provider-model-row");
      expect(rows[0]?.textContent).toContain("Claude Opus 4.7");
      expect(rows[1]?.textContent).toContain("Claude Haiku 4.5");
    });
    expect(
      usePickerFavorites.getState().isFavorite("claude", "claude-haiku-4-5"),
    ).toBe(false);
  });

  it("favorites tab is hidden when no favorites are set", async () => {
    const user = userEvent.setup();
    expect(usePickerFavorites.getState().favorites).toEqual([]);
    renderPicker();
    await openPicker(user);
    expect(
      screen.queryByTestId("provider-rail-favorites"),
    ).not.toBeInTheDocument();
  });

  it("favorites tab appears once a favorite exists and shows cross-driver favorited rows", async () => {
    const user = userEvent.setup();
    // Cross-driver: one Claude favorite + one OpenCode favorite. The
    // favorites tab should bundle both regardless of which rail is
    // active.
    usePickerFavorites
      .getState()
      .toggle("claude", "claude-haiku-4-5");
    usePickerFavorites
      .getState()
      .toggle("opencode", "openrouter/x-ai/grok-2");
    renderPicker({ provider: "codex", model: "gpt-5.4" });
    await openPicker(user);

    // Tab is now rendered.
    const favTab = screen.getByTestId("provider-rail-favorites");
    expect(favTab).toBeInTheDocument();

    await user.click(favTab);
    await waitFor(() => {
      const rows = screen.getAllByTestId("multi-provider-model-row");
      const labels = rows.map((r) => r.textContent ?? "");
      // Both favorited rows surface; non-favorited rows do not.
      expect(labels.some((l) => l.includes("Claude Haiku 4.5"))).toBe(true);
      expect(labels.some((l) => l.includes("Grok 2"))).toBe(true);
      expect(labels.some((l) => l.includes("GPT-5.4 (Codex)"))).toBe(false);
      expect(labels.some((l) => l.includes("Claude Opus 4.7"))).toBe(false);
    });
  });

  it("renders a FREE badge on free-tier rows and sorts them above paid ones", async () => {
    // Reseed the OpenCode caps so two of three rows are free-tier.
    // Sort behaviour:
    //   1. favorites first (none here)
    //   2. free models bubble above paid
    //   3. insertion order preserved within each tier
    const FREE_OPENCODE_CAPS: ProviderChatCapabilities = {
      ...OPENCODE_CAPS,
      models: [
        // Insertion order: paid, free, paid, free. After sort the
        // two free rows must precede the two paid rows.
        makeModel({
          id: "openai/gpt-5",
          label: "GPT-5",
          sub_provider: "openai",
          is_free: false,
        }),
        makeModel({
          id: "openrouter/x-ai/grok-2",
          label: "Grok 2",
          sub_provider: "openrouter",
          is_free: true,
        }),
        makeModel({
          id: "anthropic/claude-sonnet-4-6",
          label: "Claude Sonnet 4.6",
          sub_provider: "anthropic",
          is_free: false,
        }),
        makeModel({
          id: "venice/llama-3.3",
          label: "Llama 3.3",
          sub_provider: "venice",
          is_free: true,
        }),
      ],
    };
    seedStore({
      claude: CLAUDE_CAPS,
      codex: CODEX_CAPS,
      opencode: FREE_OPENCODE_CAPS,
    });

    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-opencode"));

    const rows = await screen.findAllByTestId("multi-provider-model-row");
    const labels = rows.map((r) => r.textContent ?? "");
    // Free rows occupy the top two slots regardless of insertion
    // order.
    expect(labels[0]).toMatch(/Grok 2|Llama 3\.3/);
    expect(labels[1]).toMatch(/Grok 2|Llama 3\.3/);
    // Paid rows follow.
    expect(labels[2]).not.toMatch(/Grok 2|Llama 3\.3/);

    // FREE badges render only on the two free rows.
    const badges = screen.getAllByTestId("model-row-free-badge");
    expect(badges).toHaveLength(2);
  });

  it("favorites still beat free-tier in sort order", async () => {
    // A favorited paid model must outrank a non-favorited free
    // model — the favorites tier is the strongest sort signal.
    const MIXED_OPENCODE_CAPS: ProviderChatCapabilities = {
      ...OPENCODE_CAPS,
      models: [
        makeModel({
          id: "openai/gpt-5",
          label: "GPT-5",
          sub_provider: "openai",
          is_free: false,
        }),
        makeModel({
          id: "venice/llama-3.3",
          label: "Llama 3.3",
          sub_provider: "venice",
          is_free: true,
        }),
      ],
    };
    seedStore({
      claude: CLAUDE_CAPS,
      codex: CODEX_CAPS,
      opencode: MIXED_OPENCODE_CAPS,
    });
    usePickerFavorites.getState().toggle("opencode", "openai/gpt-5");

    const user = userEvent.setup();
    renderPicker();
    await openPicker(user);
    await user.click(screen.getByTestId("provider-rail-opencode"));

    const rows = await screen.findAllByTestId("multi-provider-model-row");
    expect(rows[0]?.textContent).toContain("GPT-5"); // favorited paid
    expect(rows[1]?.textContent).toContain("Llama 3.3"); // free, no favorite
  });

  it("empty-favorites default does not break rendering", async () => {
    const user = userEvent.setup();
    // Confidence check: with zero favorites in the store, every
    // existing test surface still renders cleanly. (The earlier
    // tests in this file already prove this implicitly; pin it.)
    expect(usePickerFavorites.getState().favorites).toEqual([]);
    renderPicker();
    await openPicker(user);
    expect(
      screen.getByPlaceholderText("Search every provider's models…"),
    ).toBeInTheDocument();
    const rows = screen.getAllByTestId("multi-provider-model-row");
    expect(rows.length).toBeGreaterThan(0);
  });
});

describe("MultiProviderModelPicker — openSignal", () => {
  const renderSignal = (openSignal: number, disabled: boolean) =>
    render(
      <MultiProviderModelPicker
        provider="claude"
        model="claude-opus-4-7"
        onProviderModelChange={vi.fn()}
        openSignal={openSignal}
        disabled={disabled}
      />,
    );

  const isOpen = () =>
    screen.queryByPlaceholderText("Search every provider's models…") !== null;

  it("consumes the signal once — re-enabling after a consumed signal does not reopen", async () => {
    // Signal arrives while the picker is disabled → stays closed.
    const { rerender } = renderSignal(1, true);
    expect(isOpen()).toBe(false);

    // Session becomes ready (`disabled` → false) WITHOUT a new signal.
    // The old effect reopened on every `disabled` transition; consuming
    // the signal via a ref keeps the picker closed here.
    rerender(
      <MultiProviderModelPicker
        provider="claude"
        model="claude-opus-4-7"
        onProviderModelChange={vi.fn()}
        openSignal={1}
        disabled={false}
      />,
    );
    expect(isOpen()).toBe(false);

    // A genuine new `/model` press (incremented signal) still opens it.
    rerender(
      <MultiProviderModelPicker
        provider="claude"
        model="claude-opus-4-7"
        onProviderModelChange={vi.fn()}
        openSignal={2}
        disabled={false}
      />,
    );
    await screen.findByPlaceholderText("Search every provider's models…");
    expect(isOpen()).toBe(true);
  });
});

describe("MultiProviderModelPicker — jump shortcuts", () => {
  // The handler is a window capture-phase listener, so we dispatch
  // raw keydown events at the window. Digit detection is based on
  // `event.code` (physical key), which lets us simulate layouts
  // where the digit row is shifted: the produced `key` is then a
  // non-digit character even though `code` is still "Digit1".
  it("selects the Nth row via Ctrl+digit using event.code", async () => {
    const user = userEvent.setup();
    const { onProviderModelChange } = renderPicker({
      provider: "claude",
      model: "claude-opus-4-7",
    });
    await openPicker(user);

    fireEvent.keyDown(window, { key: "2", code: "Digit2", ctrlKey: true });

    expect(onProviderModelChange).toHaveBeenCalledWith(
      "claude",
      "claude-haiku-4-5",
    );
  });

  it("fires even when the produced key is a non-digit character (shifted-digit layouts)", async () => {
    const user = userEvent.setup();
    const { onProviderModelChange } = renderPicker({
      provider: "claude",
      model: "claude-opus-4-7",
    });
    await openPicker(user);

    // Layouts with a shifted digit row emit e.g. "&" for the physical
    // 1 key when Shift is up; only `code` identifies the digit.
    fireEvent.keyDown(window, { key: "&", code: "Digit1", ctrlKey: true });

    expect(onProviderModelChange).toHaveBeenCalledWith(
      "claude",
      "claude-opus-4-7",
    );
  });

  it("accepts numpad digits", async () => {
    const user = userEvent.setup();
    const { onProviderModelChange } = renderPicker({
      provider: "claude",
      model: "claude-opus-4-7",
    });
    await openPicker(user);

    fireEvent.keyDown(window, { key: "2", code: "Numpad2", ctrlKey: true });

    expect(onProviderModelChange).toHaveBeenCalledWith(
      "claude",
      "claude-haiku-4-5",
    );
  });

  it("still rejects the shortcut when extra modifiers are held", async () => {
    const user = userEvent.setup();
    const { onProviderModelChange } = renderPicker({
      provider: "claude",
      model: "claude-opus-4-7",
    });
    await openPicker(user);

    fireEvent.keyDown(window, {
      key: "1",
      code: "Digit1",
      ctrlKey: true,
      shiftKey: true,
    });
    fireEvent.keyDown(window, {
      key: "1",
      code: "Digit1",
      ctrlKey: true,
      altKey: true,
    });
    // No modifier at all: plain digit typing must reach the search box.
    fireEvent.keyDown(window, { key: "1", code: "Digit1" });

    expect(onProviderModelChange).not.toHaveBeenCalled();
  });
});
