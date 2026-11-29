/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { StatusIndicator, statusKind, STATUS_VOCABULARY, type StatusKind } from "./status-indicator";

afterEach(() => cleanup());

const KINDS: StatusKind[] = ["needs-you", "working", "monitoring", "done", "idle", "failed"];

function symbolOf(status: Parameters<typeof StatusIndicator>[0]["status"]) {
  const { container } = render(<StatusIndicator status={status} withTooltip={false} />);
  return container.querySelector("[data-slot=status-symbol]")!;
}

describe("StatusIndicator", () => {
  it("speaks one vocabulary for pane statuses", () => {
    expect(statusKind("permission")).toBe("needs-you");
    expect(statusKind("working")).toBe("working");
    expect(statusKind("monitoring")).toBe("monitoring");
    expect(statusKind("review")).toBe("done");
    expect(statusKind("failed")).toBe("failed");
  });

  it("draws a distinct symbol for every status, never a bare dot", () => {
    const glyphs = KINDS.map((kind) => symbolOf(kind).innerHTML);
    expect(new Set(glyphs).size).toBe(KINDS.length);
    cleanup();
    const { container } = render(<StatusIndicator status="permission" withTooltip={false} />);
    expect(container.querySelector(".rounded-full")).toBeNull();
  });

  it("names a symbol shown without its word", () => {
    render(<StatusIndicator status="permission" withTooltip={false} />);
    expect(screen.getByRole("img", { name: "Needs you" })).toBeInTheDocument();
  });

  it.each(KINDS)("shows symbol plus word for %s when asked", (kind) => {
    render(<StatusIndicator status={kind} showLabel />);
    const word = STATUS_VOCABULARY[kind].word;
    expect(screen.getByText(word)).toBeInTheDocument();
    // The word carries the meaning, so the symbol beside it stays silent.
    expect(screen.queryByRole("img")).toBeNull();
  });

  it("keeps the status's symbol when a caller supplies a more specific word", () => {
    const { container } = render(<StatusIndicator status="review" showLabel label="Done · review" />);
    expect(screen.getByText("Done · review")).toBeInTheDocument();
    expect(container.querySelector("[data-status-kind=done]")).not.toBeNull();
  });

  it("reserves weight and the hot colour for needs you", () => {
    render(<StatusIndicator status="permission" showLabel />);
    const word = screen.getByText("Needs you");
    expect(word).toHaveClass("font-semibold");
    expect(word.parentElement).toHaveClass("text-needs-you");
    cleanup();
    render(<StatusIndicator status="working" showLabel />);
    expect(screen.getByText("Working")).toHaveClass("font-medium");
  });

  it("turns only the working symbol", () => {
    for (const kind of KINDS) {
      const symbol = symbolOf(kind);
      expect(symbol.classList.contains("cm-status-spin")).toBe(kind === "working");
      cleanup();
    }
  });
});
