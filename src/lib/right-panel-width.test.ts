import { describe, expect, it } from "vitest";

import {
  MIN_CONTENT_WIDTH,
  RIGHT_PANEL_DEFAULT_WIDTH,
  RIGHT_PANEL_MIN_WIDTH,
  clampRightPanelWidth,
  defaultRightPanelWidth,
  maxRightPanelWidth,
  resolveRightPanelWidth,
} from "./right-panel-width";

describe("maxRightPanelWidth", () => {
  it("allows three quarters of the row on a normal window", () => {
    expect(maxRightPanelWidth(1600)).toBe(1200);
  });

  it("scales with the row rather than capping at a pixel number", () => {
    expect(maxRightPanelWidth(2560)).toBe(1920);
    expect(maxRightPanelWidth(3840)).toBe(2880);
  });

  it("lets the fraction rule bind at a normal laptop width", () => {
    expect(maxRightPanelWidth(992)).toBe(744);
    expect(maxRightPanelWidth(744)).toBe(744 - MIN_CONTENT_WIDTH);
  });

  it("keeps room for the chat side once the row gets tight", () => {
    expect(maxRightPanelWidth(800)).toBe(800 - MIN_CONTENT_WIDTH);
    expect(maxRightPanelWidth(600)).toBe(600 - MIN_CONTENT_WIDTH);
  });

  it("never returns less than the panel's own minimum", () => {
    expect(maxRightPanelWidth(300)).toBe(RIGHT_PANEL_MIN_WIDTH);
    expect(maxRightPanelWidth(0)).toBeGreaterThan(RIGHT_PANEL_MIN_WIDTH);
  });
});

describe("clampRightPanelWidth", () => {
  it("passes through a width that fits", () => {
    expect(clampRightPanelWidth(900, 1600)).toBe(900);
  });

  it("clamps a width the row can't give", () => {
    expect(clampRightPanelWidth(1500, 1600)).toBe(1200);
    expect(clampRightPanelWidth(900, 992)).toBe(744);
  });

  it("holds the floor", () => {
    expect(clampRightPanelWidth(10, 1600)).toBe(RIGHT_PANEL_MIN_WIDTH);
  });

  it("survives an unmeasured row instead of collapsing to the minimum", () => {
    expect(clampRightPanelWidth(900, 0)).toBe(900);
  });
});

describe("defaultRightPanelWidth", () => {
  it("opens at the full default on a roomy window", () => {
    expect(defaultRightPanelWidth(1600)).toBe(RIGHT_PANEL_DEFAULT_WIDTH);
  });

  it("scales down on a small window, never below the minimum", () => {
    expect(defaultRightPanelWidth(990)).toBe(396);
    expect(defaultRightPanelWidth(600)).toBe(RIGHT_PANEL_MIN_WIDTH);
  });

  it("falls back to the full default before the row is measured", () => {
    expect(defaultRightPanelWidth(0)).toBe(RIGHT_PANEL_DEFAULT_WIDTH);
  });
});

describe("resolveRightPanelWidth", () => {
  it("uses the default until the user drags", () => {
    expect(resolveRightPanelWidth(null, 990)).toBe(396);
  });

  it("keeps a dragged width, clamped only to what fits", () => {
    expect(resolveRightPanelWidth(700, 990)).toBe(700);
    expect(resolveRightPanelWidth(5000, 990)).toBe(maxRightPanelWidth(990));
  });

  it("caps a stored width that would squeeze the content", () => {
    expect(resolveRightPanelWidth(3000, 800)).toBe(560);
  });

  it("uses the stored width until the row is measured", () => {
    expect(resolveRightPanelWidth(900, 0)).toBe(900);
  });
});
