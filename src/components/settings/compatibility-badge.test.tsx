/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { CompatibilityBadge } from "./compatibility-badge";

afterEach(() => cleanup());

describe("CompatibilityBadge", () => {
  it.each([
    ["soft-warn", "Tool refs", "text-muted-foreground"],
    ["hard-warn", "May not work", "text-bad"],
  ] as const)("labels %s as '%s' in %s ink", (level, label, ink) => {
    render(<CompatibilityBadge level={level} />);
    const badge = screen.getByTestId("compatibility-badge");
    expect(badge).toHaveTextContent(label);
    expect(badge).toHaveAttribute("data-level", level);
    expect(badge.className).toContain(ink);
  });
});
