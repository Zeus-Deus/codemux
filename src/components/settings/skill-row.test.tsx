/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  type RenderResult,
} from "@testing-library/react";

import { TooltipProvider } from "@/components/ui/tooltip";
import type { Skill } from "@/tauri/commands";

import { SkillRow } from "./skill-row";

afterEach(() => cleanup());

function makeSkill(overrides: Partial<Skill> = {}): Skill {
  return {
    id: "id",
    name: "demo-skill",
    description: "Does demo things.",
    provider: "claude",
    scope: "user",
    skillDir: "/skills/demo",
    filePath: "/skills/demo/SKILL.md",
    body: "",
    rawFrontmatter: {},
    bundledFiles: [],
    compatibility: "compatible",
    compatibilitySignals: [],
    symlinked: false,
    pluginSlug: null,
    ...overrides,
  };
}

interface RenderOpts {
  skill?: Skill;
  enabled?: boolean;
  onToggleEnabled?: () => void;
  onView?: () => void;
  onOpenFile?: () => void;
}

function renderRow(opts: RenderOpts = {}): RenderResult {
  return render(
    <TooltipProvider>
      <SkillRow
        skill={opts.skill ?? makeSkill()}
        enabled={opts.enabled ?? true}
        onToggleEnabled={opts.onToggleEnabled ?? vi.fn()}
        onView={opts.onView ?? vi.fn()}
        onOpenFile={opts.onOpenFile ?? vi.fn()}
      />
    </TooltipProvider>,
  );
}

describe("SkillRow", () => {
  it("renders a compatible, enabled, plain skill: name, description, checked switch, no badges", () => {
    renderRow({ skill: makeSkill({ id: "demo" }) });
    expect(screen.getByText("demo-skill")).toBeInTheDocument();
    expect(screen.getByText("Does demo things.")).toBeInTheDocument();
    expect(screen.getByTestId("skill-row-switch-demo")).toHaveAttribute("aria-checked", "true");
    expect(screen.queryByTestId("compatibility-badge")).not.toBeInTheDocument();
    expect(screen.queryByTestId("skill-row-symlink-icon")).not.toBeInTheDocument();
    expect(screen.queryByTestId("skill-row-disabled-badge")).not.toBeInTheDocument();
  });

  it("hides the description block when none is set", () => {
    renderRow({ skill: makeSkill({ description: null }) });
    expect(screen.getByText("demo-skill")).toBeInTheDocument();
    expect(screen.queryByText("Does demo things.")).not.toBeInTheDocument();
  });

  it.each(["soft-warn", "hard-warn"] as const)("renders the %s compatibility badge", (level) => {
    renderRow({ skill: makeSkill({ compatibility: level }) });
    expect(screen.getByTestId("compatibility-badge")).toHaveAttribute("data-level", level);
  });

  it("View, Open-in-editor and the switch each call their handler", () => {
    const onView = vi.fn();
    const onOpenFile = vi.fn();
    const onToggleEnabled = vi.fn();
    renderRow({ skill: makeSkill({ id: "demo" }), onView, onOpenFile, onToggleEnabled });
    fireEvent.click(screen.getByRole("button", { name: /view/i }));
    fireEvent.click(screen.getByRole("button", { name: /open demo-skill in editor/i }));
    fireEvent.click(screen.getByTestId("skill-row-switch-demo"));
    expect(onView).toHaveBeenCalledTimes(1);
    expect(onOpenFile).toHaveBeenCalledTimes(1);
    expect(onToggleEnabled).toHaveBeenCalledTimes(1);
  });

  it("shows a Link2 icon (with tooltip) when the skill came via a symlink", () => {
    renderRow({ skill: makeSkill({ symlinked: true }) });
    const icon = screen.getByTestId("skill-row-symlink-icon");
    expect(icon).toBeInTheDocument();
    expect(icon).toHaveAttribute("aria-label", "Symlinked skill");
  });

  // ── Stage 5: disable toggle ──────────────────────────────────────

  it("renders disabled state: line-through name + badge + greyed row", () => {
    renderRow({ skill: makeSkill({ id: "demo" }), enabled: false });
    const row = screen.getByTestId("skill-row-demo");
    expect(row).toHaveAttribute("data-enabled", "false");
    expect(row.className).toContain("text-subtle-foreground");
    expect(row.className).not.toContain("opacity-50");
    expect(screen.getByTestId("skill-row-disabled-badge")).toHaveTextContent(
      /disabled/i,
    );
    const sw = screen.getByTestId("skill-row-switch-demo");
    expect(sw).toHaveAttribute("aria-checked", "false");
  });

  it("surfaces invalid legacy names and prevents enabling them", () => {
    const onToggleEnabled = vi.fn();
    renderRow({
      skill: makeSkill({
        id: "legacy",
        name: "Legacy_Skill",
        validationError: "skill name may contain only lowercase letters",
      }),
      onToggleEnabled,
    });
    expect(screen.getByText(/Invalid: skill name may contain/)).toBeInTheDocument();
    const sw = screen.getByTestId("skill-row-switch-legacy");
    expect(sw).toBeDisabled();
    fireEvent.click(sw);
    expect(onToggleEnabled).not.toHaveBeenCalled();
  });
});
