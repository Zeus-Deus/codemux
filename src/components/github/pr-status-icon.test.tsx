/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, afterEach } from "vitest";
import { render, cleanup } from "@testing-library/react";
import {
  PrStatusIcon,
  prStatusRecededCardHoverClass,
  prStatusSettledHoverClass,
} from "./pr-status-icon";

afterEach(cleanup);

describe("PrStatusIcon", () => {
  it("colors the glyph by PR state", () => {
    const { container } = render(<PrStatusIcon state="OPEN" />);
    const svg = container.querySelector("svg") as SVGElement;
    expect(svg.getAttribute("class")).toContain("text-status-open");
  });

  it("lets a caller's color win, so the sidebar's settled badge can hand the glyph currentColor", () => {
    // The settled row paints the whole badge (icon + "#n") from one class on
    // the button and passes `text-current` down, so number and glyph light up
    // together on hover. That only works because the built-in state color is
    // merged *before* the caller's className — tailwind-merge resolves the
    // conflict caller-wins. Reverse the `cn()` argument order inside
    // `PrStatusIcon` and the glyph silently keeps its own color.
    const { container } = render(
      <PrStatusIcon state="OPEN" className="text-current" />,
    );
    const cls = container.querySelector("svg")?.getAttribute("class") ?? "";
    expect(cls).toContain("text-current");
    expect(cls).not.toMatch(/(^|\s)text-status-open\b/);
  });

  // Same palette as the resting maps, only later — the settled shelf and a
  // receded card grey out at rest and repaint under the pointer.
  it.each([
    ["the settled row", prStatusSettledHoverClass, "settled"],
    ["a receded card", prStatusRecededCardHoverClass, "card"],
  ] as const)("defers each state's color to %s's hover/focus variants", (_name, hoverClass, group) => {
    expect(hoverClass("MERGED")).toContain(`group-hover/${group}:text-accent-violet`);
    expect(hoverClass("open")).toContain(`group-focus-within/${group}:text-status-open`);
    expect(hoverClass("closed")).toContain(`group-hover/${group}:text-bad`);
    expect(hoverClass("draft")).toContain(`group-hover/${group}:text-muted-foreground`);
    expect(hoverClass("weird")).toBeNull();
    expect(hoverClass(null)).toBeNull();
  });
});
