/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, within } from "@testing-library/react";
import type { ComponentProps } from "react";

import { TooltipProvider } from "@/components/ui/tooltip";

const layout = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/use-mobile-layout", () => ({ useMobileLayout: () => layout.mobile }));

vi.mock("@/tauri/commands", async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    listProjectFiles: vi.fn().mockResolvedValue([]),
    listProjectFolders: vi.fn().mockResolvedValue([]),
    listSkills: vi.fn().mockResolvedValue([]),
  };
});

import {
  Composer,
  composerFooterLadder,
  FOOTER_COMPACT_STEPS,
  FOOTER_MIN_GAP_EXPANDED_PX,
  FOOTER_MIN_GAP_PX,
  footerMinGapFor,
  isNarrowComposer,
  MIN_TEXTAREA_PX,
  OPEN_TEXTAREA_PX,
  nextFooterFit,
  type FooterFit,
} from "./Composer";

type ComposerProps = ComponentProps<typeof Composer>;

function baseProps(): ComposerProps {
  return {
    draft: "",
    cwd: "/repo",
    provider: "claude",
    model: null,
    permissionMode: null,
    effort: null,
    contextWindow: null,
    activeModel: null,
    effortLabelMap: {},
    permissionModes: null,
    ultrathinkInBodyText: false,
    streaming: false,
    sessionReady: true,
    showProviderPicker: false,
    mode: "default",
    onDraftChange: vi.fn(),
    onSubmit: vi.fn(),
    onStop: vi.fn(),
    onProviderModelChange: vi.fn(),
    onModelChange: vi.fn(),
    onPermissionModeChange: vi.fn(),
    onEffortChange: vi.fn(),
    onContextWindowChange: vi.fn(),
    onModeActivate: vi.fn(),
    onModeRemove: vi.fn(),
  };
}

function ui(props: Partial<ComposerProps> = {}) {
  return (
    <TooltipProvider>
      <Composer {...baseProps()} {...props} />
    </TooltipProvider>
  );
}

function renderComposer(props: Partial<ComposerProps> = {}) {
  const result = render(ui(props));
  const wrapper = () => result.getByTestId("composer-wrapper");
  const body = () => result.getByTestId("composer-body");
  const textarea = () =>
    result.container.querySelector("textarea") as HTMLTextAreaElement;
  return { ...result, wrapper, body, textarea };
}

/** A nearly full window: the only usage the composer itself shows. */
const USAGE = { used_tokens: 188_000, max_tokens: 200_000 };

afterEach(() => {
  cleanup();
  layout.mobile = false;
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("Composer box", () => {
  it("is one bordered box with the text above the toolbar, in every state", () => {
    const { wrapper, body, getByTestId, queryByTestId } = renderComposer({
      contextUsage: USAGE,
    });
    expect(wrapper()).toHaveClass("rounded-lg", "border", "border-line-strong", "bg-popover");
    // Nothing folds: the text area is always there, above the toolbar.
    expect(body()).not.toHaveAttribute("data-collapsed");
    expect(body().compareDocumentPosition(getByTestId("composer-controls-row"))).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(wrapper()).toContainElement(getByTestId("composer-controls-row"));
    expect(queryByTestId("composer-chin")).toBeNull();
    // The placeholder lives in the textarea, not in the toolbar.
    expect(getByTestId("composer-gap")).not.toHaveTextContent("Reply or steer the agent…");
    expect(wrapper().querySelector("textarea")).toHaveAttribute(
      "placeholder",
      "Reply or steer the agent…",
    );
    // A nearly full window warns from the toolbar.
    expect(getByTestId("composer-controls-row")).toContainElement(
      getByTestId("context-usage-trigger"),
    );
  });

  it("keeps the context meter out of the toolbar while the window has room", () => {
    const { queryByTestId } = renderComposer({
      contextUsage: { used_tokens: 44_000, max_tokens: 200_000 },
    });
    expect(queryByTestId("context-usage-trigger")).toBeNull();
  });

  function fitGapScenario() {
    const originalRect = HTMLElement.prototype.getBoundingClientRect;
    const gapWidth = (element: HTMLElement) =>
      element.parentElement?.querySelector('[aria-label^="Model:"]') ? 64 : 40;
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "composer-wrapper") return new DOMRect(0, 0, 358, 100);
      if (this.dataset.testid === "composer-gap") return new DOMRect(0, 0, gapWidth(this), 44);
      return originalRect.call(this);
    });
    vi.spyOn(HTMLElement.prototype, "clientWidth", "get").mockImplementation(function (this: HTMLElement) {
      return this.dataset.testid === "composer-gap" ? gapWidth(this) : 0;
    });
    vi.spyOn(HTMLElement.prototype, "scrollWidth", "get").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid !== "composer-gap") return 0;
      return this.querySelector('[data-testid="context-usage-trigger"]')
        ? Math.max(60, gapWidth(this))
        : gapWidth(this);
    });

    const props = { draft: "next", model: "claude-opus-4-8" };
    const result = renderComposer(props);
    const gap = result.getByTestId("composer-gap");
    gap.style.minWidth = "0px";
    gap.style.paddingLeft = "8px";
    // Without a readout, the small phone gap leaves the model label intact.
    expect(result.getByTitle("Claude Opus 4.8")).toHaveTextContent("Claude Opus 4.8");
    return { result, gap, props };
  }

  it("compacts until a newly shown context warning fits a 40px gap with 60px of content", () => {
    const { result, gap, props } = fitGapScenario();
    result.rerender(ui({ ...props, contextUsage: USAGE }));
    expect(result.getByTestId("context-usage-trigger")).toBeInTheDocument();
    expect(result.getByRole("button", { name: "Model: Claude Opus 4.8" })).toBeInTheDocument();
    expect(gap.scrollWidth).toBeLessThanOrEqual(gap.clientWidth);
  });

  it("compacts for the phone's quiet readout when its first snapshot arrives", () => {
    layout.mobile = true;
    const { result, gap, props } = fitGapScenario();
    result.rerender(ui({ ...props, contextUsage: { used_tokens: 44_000, max_tokens: 200_000 } }));
    expect(result.getByRole("button", { name: "Context window 22% used" })).toHaveTextContent(/^22%$/);
    expect(result.getByRole("button", { name: "Model: Claude Opus 4.8" })).toBeInTheDocument();
    expect(gap.scrollWidth).toBeLessThanOrEqual(gap.clientWidth);
  });

  it("turns the gap into 'Enter to queue' while a turn streams", () => {
    const { getByTestId } = renderComposer({ draft: "next", streaming: true });
    expect(getByTestId("composer-gap")).toHaveTextContent("Enter to queue");
  });

  it("keeps delivery available without a keyboard shortcut competing for phone space", () => {
    layout.mobile = true;
    const { getByTestId, getByRole } = renderComposer({ draft: "next", streaming: true });
    expect(getByTestId("composer-gap")).not.toHaveTextContent("Enter to queue");
    expect(getByRole("button", { name: "Message delivery: Queue" })).toBeInTheDocument();
  });

  it("offers Stop but no delivery choice while a turn streams without a draft", () => {
    const { queryByRole, getByRole } = renderComposer({ streaming: true });
    // Queue / steer only appears once there is something to send.
    expect(queryByRole("button", { name: /Message delivery/ })).toBeNull();
    expect(getByRole("button", { name: "Stop" })).toBeInTheDocument();
  });

  it("offers queue / steer once there is a draft to send mid-turn", () => {
    const { getByRole } = renderComposer({ draft: "next", streaming: true });
    expect(getByRole("button", { name: "Message delivery: Queue" })).toBeInTheDocument();
  });

  it("keeps model and access in the toolbar whether or not there is text", () => {
    const permissionModes = [
      { value: "bypassPermissions", label: "Full access", description: "", is_default: true },
    ];
    const resting = renderComposer({ permissionModes });
    expect(resting.getByTestId("composer-controls-row")).toContainElement(
      resting.getByRole("button", { name: /Full access/ }),
    );
    cleanup();

    const typing = renderComposer({ permissionModes, draft: "x" });
    expect(typing.getByTestId("composer-controls-row")).toContainElement(
      typing.getByRole("button", { name: /Full access/ }),
    );
  });

  it("puts a strip slot under the box without folding anything", () => {
    const { wrapper, getByText, queryByTestId } = renderComposer({
      belowComposerSlot: <div>project · branch</div>,
    });
    const strip = getByText("project · branch");
    expect(wrapper().contains(strip)).toBe(false);
    expect(wrapper().compareDocumentPosition(strip)).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
    expect(queryByTestId("composer-chin")).toBeNull();
  });

  it("uses the 72px textarea floor on drafts and one line on a live box", () => {
    const draft = renderComposer({ isDraft: true });
    expect(draft.textarea().style.minHeight).toBe(`${MIN_TEXTAREA_PX}px`);
    cleanup();

    const live = renderComposer();
    expect(live.textarea().style.minHeight).toBe(`${OPEN_TEXTAREA_PX}px`);
    expect(live.textarea().style.maxHeight).toBe("220px");
  });

  it("keeps the caret after a send without the box changing shape", () => {
    const onSubmit = vi.fn();
    const result = renderComposer({ draft: "ship it", onSubmit });
    act(() => result.textarea().focus());
    fireEvent.keyDown(result.textarea(), { key: "Enter" });
    expect(onSubmit).toHaveBeenCalledOnce();
    result.rerender(ui({ draft: "", onSubmit }));
    expect(document.activeElement).toBe(result.textarea());
    expect(result.body()).not.toHaveAttribute("data-collapsed");
  });

  it("focusOnMount carries the caret into the box", () => {
    const result = renderComposer({ focusOnMount: true });
    expect(document.activeElement).toBe(result.textarea());
  });

  it("a pane drag names the box as the drop target", () => {
    const { wrapper, getByTestId, rerender, queryByTestId } = renderComposer({
      paneDragActive: true,
    });
    expect(wrapper()).toHaveAttribute("data-drop-target");
    expect(getByTestId("composer-drop-target")).toHaveTextContent("Drop images to attach");
    rerender(ui({ paneDragActive: false }));
    expect(wrapper()).not.toHaveAttribute("data-drop-target");
    expect(queryByTestId("composer-drop-target")).toBeNull();
  });

  it("docks the strip slot above the box, outside it", () => {
    const { wrapper, getByText } = renderComposer({
      stripSlot: <div>strip here</div>,
    });
    const strip = getByText("strip here");
    expect(wrapper().contains(strip)).toBe(false);
    expect(strip.compareDocumentPosition(wrapper())).toBe(
      Node.DOCUMENT_POSITION_FOLLOWING,
    );
  });
});

describe("isNarrowComposer", () => {
  it("counts a box under 400px as narrow", () => {
    expect(isNarrowComposer(400)).toBe(false);
    expect(isNarrowComposer(399)).toBe(true);
  });
});

describe("composerFooterLadder", () => {
  it("gives up labels in order: leaf model, access, effort, model, config", () => {
    expect(composerFooterLadder(0)).toEqual({
      leafModelLabel: false,
      accessIconOnly: false,
      effortIconOnly: false,
      modelIconOnly: false,
      configInMenu: false,
    });
    expect(composerFooterLadder(2)).toMatchObject({
      leafModelLabel: true,
      accessIconOnly: true,
      effortIconOnly: false,
    });
    expect(composerFooterLadder(4)).toMatchObject({
      modelIconOnly: true,
      configInMenu: false,
    });
    expect(composerFooterLadder(FOOTER_COMPACT_STEPS).configInMenu).toBe(true);
  });
});

describe("nextFooterFit", () => {
  const fit = (level: number, fitWidths: number[] = []): FooterFit => ({
    key: "k",
    level,
    fitWidths,
  });

  it("holds while the gap is wide enough", () => {
    const prev = fit(0);
    expect(nextFooterFit(prev, "k", 700, FOOTER_MIN_GAP_PX)).toBe(prev);
  });

  it("steps in and records the width at which the step fits again", () => {
    expect(nextFooterFit(fit(0), "k", 540, FOOTER_MIN_GAP_PX - 30)).toEqual(
      fit(1, [570]),
    );
  });

  it("steps back out once the pill reaches the recorded width", () => {
    const prev = fit(2, [570, 600]);
    expect(nextFooterFit(prev, "k", 599, 200)).toBe(prev);
    expect(nextFooterFit(prev, "k", 600, 200)).toEqual(fit(1, [570]));
  });

  it("stops at the last step", () => {
    const prev = fit(FOOTER_COMPACT_STEPS, [500, 520, 540, 560, 580]);
    expect(nextFooterFit(prev, "k", 300, 10)).toBe(prev);
  });

  it("measures against the given minimum gap", () => {
    // A phone's card leaves only 30px of gap: enough there, not on desktop.
    const prev = fit(0);
    expect(nextFooterFit(prev, "k", 358, 30, 12)).toBe(prev);
    expect(nextFooterFit(prev, "k", 358, 10, 12)).toEqual(fit(1, [360]));
  });

  it("re-fits from step 0 when the content changes", () => {
    expect(nextFooterFit(fit(3, [500, 520, 540]), "k2", 400, 10)).toEqual({
      key: "k2",
      level: 0,
      fitWidths: [],
    });
  });
});

describe("footerMinGapFor", () => {
  it("keeps room for the placeholder while the card can still collapse", () => {
    expect(footerMinGapFor(400)).toBe(FOOTER_MIN_GAP_PX);
  });

  it("only asks for a sliver of gap once the card never collapses", () => {
    expect(footerMinGapFor(358)).toBe(FOOTER_MIN_GAP_EXPANDED_PX);
  });

  it("stays above the gap's own floor, so an overflowing row still steps", () => {
    // Desktop reserves 50px for the context ring; a phone only has padding.
    expect(footerMinGapFor(358, 50)).toBe(54);
    expect(footerMinGapFor(358, 8)).toBe(12);
  });
});

describe("Composer /permissions", () => {
  it("opens the access picker from the + menu once the row has moved it there", async () => {
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockImplementation(function (this: HTMLElement) {
      if (this.dataset.testid === "composer-wrapper") return new DOMRect(0, 0, 300, 100);
      return new DOMRect(0, 0, 0, 0);
    });
    const result = renderComposer({
      draft: "/permissions",
      permissionModes: [
        { value: "default", label: "Ask", description: "", is_default: true },
        { value: "bypassPermissions", label: "Full access", description: "", is_default: false },
      ],
    });
    // The row gave up its last step: access lives in the + menu.
    const row = within(result.getByTestId("composer-controls-row"));
    expect(row.queryByRole("button", { name: /Ask/ })).toBeNull();
    const textarea = result.textarea();
    fireEvent.focus(textarea);
    await act(async () => {});
    fireEvent.keyDown(textarea, { key: "Enter" });
    await act(async () => {
      await new Promise((resolve) => requestAnimationFrame(() => resolve(null)));
    });
    const menu = within(result.getByTestId("composer-command-menu"));
    expect(menu.getByRole("button", { name: /Ask/ })).toHaveAttribute("data-state", "open");
  });
});
