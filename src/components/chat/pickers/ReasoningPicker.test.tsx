/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ChatModelInfo } from "@/tauri/types";
import { ReasoningPicker } from "./ReasoningPicker";

afterEach(() => {
  // Radix Popover portals content into document.body; React Testing
  // Library's default `render` doesn't clean that up between tests
  // without an explicit `cleanup()`.
  cleanup();
});

// Opus 4.7 — full capability payload. Effort axis populated, context
// axis has two options with `1M` as the production default (highest-
// is-default rule).
const OPUS_4_7: ChatModelInfo = {
  id: "claude-opus-4-7",
  label: "Claude Opus 4.7",
  description: null,
  effort_levels: ["low", "medium", "high", "xhigh", "max"],
  default_effort: "xhigh",
  prompt_injected_effort_levels: ["ultrathink"],
  context_window_options: [
    { value: "200k", label: "200k", is_default: false },
    { value: "1m", label: "1M", is_default: true },
  ],
  supports_adaptive_thinking: true,
  supports_thinking_toggle: false,
  supports_fast_mode: false,
  supports_images: true,
  sub_provider: null,
  is_free: false,
};

// Haiku — neither axis. Picker should hide entirely.
const HAIKU: ChatModelInfo = {
  ...OPUS_4_7,
  id: "claude-haiku-4-5",
  effort_levels: [],
  default_effort: null,
  prompt_injected_effort_levels: [],
  context_window_options: [],
};

// Effort-only: multiple levels, no context-window choice.
const OPUS_4_5: ChatModelInfo = {
  ...OPUS_4_7,
  id: "claude-opus-4-5",
  effort_levels: ["low", "medium", "high", "max"],
  default_effort: "high",
  prompt_injected_effort_levels: [],
  context_window_options: [],
};

const FAST_CAPABLE: ChatModelInfo = {
  ...OPUS_4_5,
  id: "gpt-5.6-codex",
  label: "GPT-5.6 Codex",
  supports_fast_mode: true,
};

const SERVICE_TIER_ONLY: ChatModelInfo = {
  ...HAIKU,
  id: "service-tier-only",
  supports_fast_mode: true,
};

// Context-only edge case: a hypothetical future model that offers
// context-window choice without effort. No current Claude model looks
// like this, but the picker's branches support it — test it.
const CONTEXT_ONLY: ChatModelInfo = {
  ...OPUS_4_7,
  id: "context-only-model",
  effort_levels: [],
  default_effort: null,
  prompt_injected_effort_levels: [],
};

const LABEL_MAP = {
  low: "Low",
  medium: "Medium",
  high: "High",
  xhigh: "Extra High",
  max: "Max",
  ultrathink: "Ultrathink",
};

type Props = Parameters<typeof ReasoningPicker>[0];

function renderPicker(overrides: Partial<Props> = {}) {
  const onEffortChange = vi.fn();
  const onContextWindowChange = vi.fn();
  const onServiceTierChange = vi.fn();
  const utils = render(
    <TooltipProvider>
      <ReasoningPicker
        model={OPUS_4_7}
        effortValue={null}
        contextWindowValue={null}
        labelMap={LABEL_MAP}
        ultrathinkInBodyText={false}
        serviceTier="default"
        onEffortChange={onEffortChange}
        onContextWindowChange={onContextWindowChange}
        onServiceTierChange={onServiceTierChange}
        {...overrides}
      />
    </TooltipProvider>,
  );
  const trigger = utils.container.querySelector("button") as HTMLElement | null;
  return {
    ...utils,
    onEffortChange,
    onContextWindowChange,
    onServiceTierChange,
    trigger,
  };
}

describe("ReasoningPicker — render", () => {
  it.each([
    ["model is null (capabilities unavailable)", null],
    ["the model has no configurable runtime options (Haiku)", HAIKU],
  ])("hides when %s", (_name, model) => {
    const { container } = renderPicker({ model });
    expect(container.querySelector("button")).toBeNull();
  });

  it("renders for a service-tier-only model", () => {
    const { trigger } = renderPicker({ model: SERVICE_TIER_ONLY });
    expect(trigger).not.toBeNull();
    expect(trigger).toHaveTextContent("Standard");
  });

  it("shows a compact bolt in the closed trigger only while fast mode is enabled", () => {
    const { trigger, unmount } = renderPicker({
      model: FAST_CAPABLE,
      effortValue: "high",
      serviceTier: "fast",
    });
    expect(trigger).toHaveTextContent("High");
    expect(trigger).not.toHaveTextContent("Fast");
    expect(screen.getByTestId("fast-mode-indicator")).toBeInTheDocument();
    expect(trigger).toHaveAttribute(
      "aria-label",
      "Reasoning: High; service tier: Fast",
    );
    unmount();
    renderPicker({ model: FAST_CAPABLE, effortValue: "high", serviceTier: "default" });
    expect(screen.queryByTestId("fast-mode-indicator")).not.toBeInTheDocument();
  });

  // Option C fallback: a null or unsupported slice value resolves to the
  // model's default (OPUS_4_7: `xhigh` → "Extra High", `1m` → "1M").
  it.each([
    ["'Effort · Context' when both axes are populated", OPUS_4_7, "xhigh", "1m", ["Extra High", "1M", "·"], []],
    ["just the effort label when the model has no context axis", OPUS_4_5, "high", null, ["High"], ["·"]],
    ["just the context label when the model has no effort axis", CONTEXT_ONLY, null, "200k", ["200k"], ["·"]],
    ["the default effort when effortValue is null", OPUS_4_7, null, "1m", ["Extra High"], []],
    ["the default context when contextWindowValue is null", OPUS_4_7, "xhigh", null, ["1M"], []],
    ["caller-provided non-default values", OPUS_4_7, "medium", "200k", ["Medium", "200k"], []],
    ["defaults when the slice values aren't supported options", OPUS_4_7, "not-a-real-level", "2g", ["Extra High", "1M"], []],
  ] as const)("pill shows %s", (_name, model, effortValue, contextWindowValue, contains, excludes) => {
    const { trigger } = renderPicker({ model, effortValue, contextWindowValue });
    for (const text of contains) expect(trigger!.textContent).toContain(text);
    for (const text of excludes) expect(trigger!.textContent).not.toContain(text);
  });

  it("disabled prop applies to the trigger", () => {
    const { trigger } = renderPicker({ disabled: true });
    expect(trigger!.hasAttribute("disabled")).toBe(true);
  });
});

describe("ReasoningPicker — dropdown structure", () => {
  it.each([
    ["both sections for a model with both axes", OPUS_4_7, ["Effort", "Context window"], []],
    ["no Context Window section when the model has ≤1 option (Opus 4.5)", OPUS_4_5, ["Effort"], ["Context window"]],
    ["no Effort section when the model has no effort levels", CONTEXT_ONLY, ["Context window"], ["Effort"]],
  ] as const)("renders %s", async (_name, model, shown, hidden) => {
    const user = userEvent.setup();
    const { trigger } = renderPicker({ model });
    await user.click(trigger!);
    // The chooser is named by what it sets.
    expect(await screen.findByRole("dialog", { name: "Reasoning options" })).toBeInTheDocument();
    for (const heading of shown) expect(screen.getByText(heading)).toBeInTheDocument();
    for (const heading of hidden) expect(screen.queryByText(heading)).toBeNull();
  });

  it("starts the keyboard highlight on the current effort, not the first row", async () => {
    const user = userEvent.setup();
    const { trigger } = renderPicker({ effortValue: "high" });
    await user.click(trigger!);
    const highlighted = await screen.findByRole("option", { selected: true });
    expect(highlighted).toHaveTextContent("High");
    expect(highlighted).not.toHaveTextContent("Extra High");
  });

  it("adds Service tier only for fast-capable models", async () => {
    const user = userEvent.setup();
    const { trigger } = renderPicker({ model: FAST_CAPABLE });
    await user.click(trigger!);
    expect(await screen.findByText("Service tier")).toBeInTheDocument();
    expect(screen.getByText("Standard")).toBeInTheDocument();
    expect(screen.getByText("Fast")).toBeInTheDocument();
  });

  it("lists every native + prompt-injected effort level and context option, marking each default", async () => {
    const user = userEvent.setup();
    const { trigger } = renderPicker();
    await user.click(trigger!);
    const options = (await screen.findAllByRole("option")).map(
      (el) => el.textContent ?? "",
    );
    for (const label of [
      "Low",
      "Medium",
      "High",
      "Extra High",
      "Max",
      "Ultrathink",
      ...OPUS_4_7.context_window_options.map((opt) => opt.label),
    ]) {
      expect(options.some((t) => t.includes(label))).toBe(true);
    }
    // One marker for Extra High (effort default), one for 1M (context default).
    const defaults = screen.getAllByText(/\(default\)/).map((el) => el.parentElement?.textContent ?? "");
    expect(defaults.some((t) => t.includes("Extra High"))).toBe(true);
    expect(defaults.some((t) => t.includes("1M"))).toBe(true);
  });
});

describe("ReasoningPicker — interaction", () => {
  it.each([
    ["Medium", "medium"],
    ["Ultrathink", "ultrathink"],
  ])("clicking the %s effort row fires onEffortChange with its id", async (label, id) => {
    const user = userEvent.setup();
    const { trigger, onEffortChange } = renderPicker();
    await user.click(trigger!);
    await user.click(await screen.findByText(label));
    expect(onEffortChange).toHaveBeenCalledWith(id);
  });

  // Ultrathink is an effort-axis concept, so the context-window rows stay
  // clickable even when the body contains the token.
  it.each([false, true])("clicking a context-window row fires onContextWindowChange (ultrathink in body=%s)", async (ultrathinkInBodyText) => {
    const user = userEvent.setup();
    const { trigger, onContextWindowChange } = renderPicker({
      ultrathinkInBodyText,
      contextWindowValue: "1m",
    });
    await user.click(trigger!);
    const opts = await screen.findAllByRole("option");
    const target = opts.find((el) => (el.textContent ?? "").includes("200k"));
    expect(target).toBeDefined();
    await user.click(target!);
    expect(onContextWindowChange).toHaveBeenCalledWith("200k");
  });

  it("ultrathinkInBodyText shows the warning banner and blocks effort selection", async () => {
    const user = userEvent.setup();
    const { trigger, onEffortChange } = renderPicker({
      ultrathinkInBodyText: true,
    });
    await user.click(trigger!);
    expect(
      await screen.findByText(/Your prompt contains "ultrathink"/i),
    ).toBeInTheDocument();
    await user.click(screen.getByText("Low"));
    expect(onEffortChange).not.toHaveBeenCalled();
  });

  it.each([
    ["Fast", "default", "fast"],
    ["Standard", "fast", "default"],
  ])("selecting %s fires the existing fast-mode callback", async (label, serviceTier, expected) => {
    const user = userEvent.setup();
    const { trigger, onServiceTierChange } = renderPicker({
      model: FAST_CAPABLE,
      serviceTier,
    });
    await user.click(trigger!);
    const options = await screen.findAllByRole("option");
    const row = options.find((option) => (option.textContent ?? "").startsWith(label));
    expect(row).toBeDefined();
    await user.click(row!);
    expect(onServiceTierChange).toHaveBeenCalledWith(expected);
  });
});

describe("ReasoningPicker — effort descriptions", () => {
  // Codex ships a blurb per effort level over `model/list`; Claude and
  // OpenCode report none. Both shapes have to read correctly.
  const CODEX_MODEL: ChatModelInfo = {
    ...OPUS_4_7,
    id: "gpt-5.4",
    effort_levels: ["medium", "high", "xhigh", "max", "ultra"],
    default_effort: "medium",
    prompt_injected_effort_levels: [],
    context_window_options: [],
    effort_descriptions: {
      high: "Provider-authored wording",
      max: "Maximum reasoning depth for the hardest problems",
    },
  };

  it("prefers the provider-reported description, falling back per level to the built-in map", async () => {
    const user = userEvent.setup();
    const { trigger } = renderPicker({ model: CODEX_MODEL });
    await user.click(trigger!);
    expect(
      await screen.findByText("Provider-authored wording"),
    ).toBeInTheDocument();
    // The built-in text for `high` must not also render.
    expect(screen.queryByText("Thorough reasoning")).toBeNull();
    // `ultra` has no provider blurb in this payload, so the picker's own
    // fallback line has to fill the row's second line.
    expect(
      screen.getByText("Deepest reasoning with automatic task delegation"),
    ).toBeInTheDocument();
  });

  it("uses the built-in map throughout when effort_descriptions is absent", async () => {
    const user = userEvent.setup();
    // OPUS_4_7 omits the field entirely — the pre-existing payload shape.
    const { trigger } = renderPicker();
    await user.click(trigger!);
    expect(await screen.findByText("Thorough reasoning")).toBeInTheDocument();
    expect(screen.getByText("Extra-thorough reasoning")).toBeInTheDocument();
  });
});


describe("advertised service tiers", () => {
  const model: ChatModelInfo = {
    ...FAST_CAPABLE,
    service_tiers: [
      { value: "priority", label: "Fast", description: "Premium speed" },
      { value: "ultrafast", label: "Ultrafast", description: "Even faster, higher usage" },
    ],
  };

  // The catalog's own IDs win over the legacy fast-mode boolean.
  it.each([
    ["Ultrafast", "ultrafast"],
    ["Fast", "priority"],
  ])("offers %s and sends its native ID", async (label, id) => {
    const user = userEvent.setup();
    const { trigger, onServiceTierChange } = renderPicker({ model });
    await user.click(trigger!);
    await user.click(screen.getByText(label));
    expect(onServiceTierChange).toHaveBeenCalledWith(id);
  });

  it("reflects Ultrafast in the accessible name", () => {
    renderPicker({ model, serviceTier: "ultrafast" });
    expect(screen.getByRole("button", { name: /service tier: Ultrafast/ })).toBeInTheDocument();
  });

  it("does not offer Ultrafast when the model only advertises Fast", async () => {
    const user = userEvent.setup();
    const { trigger } = renderPicker({ model: { ...model, service_tiers: model.service_tiers?.slice(0, 1) } });
    await user.click(trigger!);
    expect(screen.queryByText("Ultrafast")).not.toBeInTheDocument();
  });
});
