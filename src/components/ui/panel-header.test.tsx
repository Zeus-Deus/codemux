/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { geometryFingerprint } from "@/lib/geometry-fingerprint";

import { PanelHeader } from "./panel-header";

afterEach(() => cleanup());

describe("PanelHeader", () => {
  it("ships two documented heights with the same padding, gap and slot, and no rule unless asked", () => {
    render(
      <>
        <PanelHeader variant="floating" data-testid="floating" />
        <PanelHeader variant="inline" data-testid="inline" />
        <PanelHeader className="border-b border-line" data-testid="ruled" />
      </>,
    );
    const floating = screen.getByTestId("floating");
    const inline = screen.getByTestId("inline");

    // 40px of GUI chrome that overlaps content, 36px of in-flow bar.
    expect(floating).toHaveClass("h-10");
    expect(inline).toHaveClass("h-9");
    expect(geometryFingerprint(floating)).not.toBe(
      geometryFingerprint(inline),
    );
    for (const header of [floating, inline]) {
      expect(header).toHaveAttribute("data-slot", "panel-header");
      expect(header).toHaveClass("items-center", "gap-2", "px-2.5");
      // Space and type separate a header from its content. A call site that
      // genuinely needs the seam asks for it.
      expect(header.className).not.toMatch(/border-b/);
    }
    expect(screen.getByTestId("ruled")).toHaveClass("border-b", "border-line");
  });

  it("defaults to an inline header landmark that keeps its height under an inset override or asChild", () => {
    const { container } = render(
      <>
        <PanelHeader data-testid="header" />
        {/* Dense pane chrome (the browser toolbar) needs tighter padding; it
            must not have to re-declare the height to get it. */}
        <PanelHeader className="px-1" data-testid="dense" />
        <PanelHeader asChild>
          <div data-testid="delegated" />
        </PanelHeader>
      </>,
    );
    const header = screen.getByTestId("header");
    expect(header).toHaveAttribute("data-variant", "inline");
    expect(header).toHaveClass("h-9");
    expect(container.querySelector("header")).not.toBeNull();
    const dense = screen.getByTestId("dense");
    expect(dense).toHaveClass("px-1", "h-9");
    expect(dense).not.toHaveClass("px-2.5");
    expect(screen.getByTestId("delegated").tagName).toBe("DIV");
    expect(screen.getByTestId("delegated")).toHaveClass("h-9");
  });
});
