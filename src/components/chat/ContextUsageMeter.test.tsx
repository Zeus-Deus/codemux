/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render as rtlRender, screen } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { ComponentProps, ReactElement } from "react";

import type { ContextUsageSnapshot } from "@/tauri/events";

import { ContextUsageMeter, contextNearlyFull } from "./ContextUsageMeter";

const layout = vi.hoisted(() => ({ mobile: false }));
vi.mock("@/hooks/use-mobile-layout", () => ({ useMobileLayout: () => layout.mobile }));

// The app mounts one TooltipProvider at the root; tests supply it the same way.
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TooltipProvider });

type MeterProps = ComponentProps<typeof ContextUsageMeter>;

afterEach(() => {
  cleanup();
  layout.mobile = false;
});

function baseProps(overrides: Partial<MeterProps> = {}): MeterProps {
  return {
    usage: { used_tokens: 188_000, max_tokens: 200_000 },
    ...overrides,
  };
}

function snapshot(
  overrides: Partial<ContextUsageSnapshot> = {},
): ContextUsageSnapshot {
  return { used_tokens: 188_000, max_tokens: 200_000, ...overrides };
}

/** Render, then click the trigger so the popover contents mount. */
function open(props: MeterProps) {
  render(<ContextUsageMeter {...props} />);
  fireEvent.click(screen.getByTestId("context-usage-trigger"));
}

describe("contextNearlyFull", () => {
  it("is true only past 90% of a known window", () => {
    expect(contextNearlyFull(snapshot())).toBe(true);
    expect(contextNearlyFull(snapshot({ used_tokens: 180_000 }))).toBe(false);
    expect(contextNearlyFull(snapshot({ max_tokens: null }))).toBe(false);
    expect(contextNearlyFull(snapshot({ max_tokens: null }), 200_000)).toBe(true);
    expect(contextNearlyFull(null)).toBe(false);
  });
});

describe("ContextUsageMeter (the composer's nearly-full warning)", () => {
  // Below 90% the details card has the meter; exactly 90% is not yet a warning.
  it.each([
    ["without a usage snapshot", baseProps({ usage: null })],
    ["while the window has room", baseProps({ usage: snapshot({ used_tokens: 180_000 }) })],
    ["against an unknown window", baseProps({ usage: snapshot({ max_tokens: null }), seedMaxTokens: null })],
  ])("renders nothing %s", (_, props) => {
    const { container } = render(<ContextUsageMeter {...props} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("says how full the window is, in words and the failure ink", () => {
    render(<ContextUsageMeter {...baseProps()} />);
    const trigger = screen.getByTestId("context-usage-trigger");
    expect(trigger).toHaveAttribute("aria-label", "Context window 94% used");
    expect(trigger).toHaveTextContent("Context 94% full");
    expect(trigger).toHaveClass("text-bad");
  });

  it("opens the exact numbers and a meter", () => {
    open(baseProps());
    expect(screen.getByText("Context window")).toBeInTheDocument();
    expect(screen.getByTestId("context-usage-readout")).toHaveTextContent(
      "94% · 188k/200k",
    );
    const meter = screen.getByRole("meter", { name: "Context window used" });
    expect(meter).toHaveAttribute("aria-valuenow", "94");
    expect(meter).toHaveAttribute("aria-valuemin", "0");
    expect(meter).toHaveAttribute("aria-valuemax", "100");
  });

  it("uses the capability seed until the provider reports a window", () => {
    open(
      baseProps({
        usage: snapshot({ max_tokens: null }),
        seedMaxTokens: 200_000,
      }),
    );
    expect(screen.getByTestId("context-usage-readout")).toHaveTextContent(
      "94% · 188k/200k",
    );
  });

  it("shows the total-processed row only once it exceeds live usage", () => {
    open(baseProps({ usage: snapshot({ total_processed_tokens: 391_000 }) }));
    const row = screen.getByTestId("context-usage-total-processed");
    expect(row).toHaveTextContent("Total processed");
    expect(row).toHaveTextContent("391k");
  });

  it.each([
    ["does not exceed live usage", snapshot({ total_processed_tokens: 188_000 })],
    ["is omitted", snapshot()],
  ])("hides the total-processed row when it %s", (_, usage) => {
    open(baseProps({ usage }));
    expect(screen.queryByTestId("context-usage-total-processed")).toBeNull();
  });

  it.each([
    ["Claude", /Claude automatically compacts its context when needed/],
    [undefined, /The agent automatically compacts its context when needed/],
  ])("notes auto-compaction when flagged (provider: %s)", (providerLabel, note) => {
    open(baseProps({ usage: snapshot({ compacts_automatically: true }), providerLabel }));
    expect(screen.getByText(note)).toBeInTheDocument();
  });

  it("omits the compaction note unless the flag is set", () => {
    open(baseProps({ providerLabel: "Claude" }));
    expect(screen.queryByText(/automatically compacts/)).toBeNull();
  });
});

describe("ContextUsageMeter on the phone layout", () => {
  it("keeps a quiet readout below the warning level, where no details card exists", () => {
    layout.mobile = true;
    render(<ContextUsageMeter usage={snapshot({ used_tokens: 82_000 })} />);
    const trigger = screen.getByTestId("context-usage-trigger");
    expect(trigger).toHaveTextContent(/^41%$/);
    expect(trigger).toHaveAccessibleName("Context window 41% used");
    expect(trigger.className).not.toContain("text-bad");
  });

  it("keeps the warning and full details behind a compact percentage", () => {
    layout.mobile = true;
    open(baseProps());
    const trigger = screen.getByRole("button", { name: "Context window 94% used" });
    expect(trigger).toHaveTextContent(/^94%$/);
    expect(trigger).toHaveClass("text-bad");
    expect(screen.getByTestId("context-usage-readout")).toHaveTextContent("94% · 188k/200k");
  });

  it("falls back to the token count when the provider reports no window size", () => {
    layout.mobile = true;
    render(<ContextUsageMeter usage={{ used_tokens: 82_000, max_tokens: null }} />);
    const trigger = screen.getByTestId("context-usage-trigger");
    expect(trigger).toHaveTextContent("82k tokens");
    fireEvent.click(trigger);
    expect(screen.queryByRole("meter")).toBeNull();
  });

  it("stays out of the desktop composer below the warning level", () => {
    render(<ContextUsageMeter usage={snapshot({ used_tokens: 82_000 })} />);
    expect(screen.queryByTestId("context-usage-trigger")).toBeNull();
  });
});
