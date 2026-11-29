/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";

import { Meter } from "./meter";
import { ProjectTag, projectInitials } from "./project-tag";
import { ProviderLogoStack } from "./provider-logo-stack";

afterEach(() => cleanup());

describe("projectInitials", () => {
  it("takes the first letters of the first two words", () => {
    expect(projectInitials("ledger-api")).toBe("LA");
    expect(projectInitials("personal site")).toBe("PS");
    expect(projectInitials("myProject")).toBe("MP");
  });

  it("takes the first letter and the next consonant of a single word", () => {
    expect(projectInitials("vexis")).toBe("VX");
    expect(projectInitials("a")).toBe("A");
    expect(projectInitials("")).toBe("?");
  });
});

describe("ProjectTag", () => {
  it("names the project in full and tints from its colour", () => {
    render(<ProjectTag name="vexis" color="#e0903a" />);
    const tag = screen.getByRole("img", { name: "vexis" });
    expect(tag).toHaveTextContent("VX");
    expect(tag.style.backgroundColor).toContain("color-mix");
  });

  it("stays a neutral chip without a colour", () => {
    render(<ProjectTag name="codemux" />);
    const tag = screen.getByRole("img", { name: "codemux" });
    expect(tag).toHaveClass("bg-surface-3");
    expect(tag.getAttribute("style")).toBeNull();
  });
});

describe("ProviderLogoStack", () => {
  it("draws one logo per provider, current last, under one name", () => {
    const { container } = render(<ProviderLogoStack providers={["claude", "codex", "claude"]} />);
    expect(screen.getByRole("img", { name: "Codex, Claude" })).toBeInTheDocument();
    const logos = container.querySelectorAll("img[data-provider]");
    expect([...logos].map((logo) => logo.getAttribute("data-provider"))).toEqual(["codex", "claude"]);
  });

  it("renders nothing for no providers", () => {
    const { container } = render(<ProviderLogoStack providers={[]} />);
    expect(container).toBeEmptyDOMElement();
  });
});

describe("Meter", () => {
  it("reports its value as a meter and prints the percentage on request", () => {
    render(<Meter value={84_000} max={200_000} label="Context used" showPercentage />);
    const meter = screen.getByRole("meter", { name: "Context used" });
    expect(meter).toHaveAttribute("aria-valuenow", "84000");
    expect(meter).toHaveAttribute("aria-valuetext", "42%");
    expect(screen.getByText("42%")).toBeInTheDocument();
  });

  it("clamps out-of-range values", () => {
    render(<Meter value={150} label="Usage" />);
    expect(screen.getByRole("meter", { name: "Usage" })).toHaveAttribute("aria-valuenow", "100");
    expect(screen.queryByText("100%")).toBeNull();
  });
});
