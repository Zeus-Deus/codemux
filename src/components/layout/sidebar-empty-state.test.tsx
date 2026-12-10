import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render, screen } from "@testing-library/react";
import { PLATES, SidebarEmptyState, pickPlateIndex } from "./sidebar-empty-state";
import { BRIAREUS_PLATE_SRCS } from "@/lib/plates";
import { useSyncedSettingsStore } from "@/stores/synced-settings-store";
import type { AppBackdropChoice } from "@/tauri/types";

const initialSettings = useSyncedSettingsStore.getState().settings;
function setBackdrop(backdrop: AppBackdropChoice) {
  useSyncedSettingsStore.setState({
    settings: { ...initialSettings, appearance: { ...initialSettings.appearance, backdrop } },
  });
}

describe("pickPlateIndex", () => {
  it("never repeats the previous plate, for any draw", () => {
    for (let last = 0; last < PLATES.length; last++) {
      for (let step = 0; step < 100; step++) {
        const pick = pickPlateIndex(last, PLATES.length, step / 100);
        expect(pick).not.toBe(last);
        expect(pick).toBeGreaterThanOrEqual(0);
        expect(pick).toBeLessThan(PLATES.length);
      }
    }
  });

  it("can still reach every other plate", () => {
    const seen = new Set<number>();
    for (let step = 0; step < 1000; step++) seen.add(pickPlateIndex(3, PLATES.length, step / 1000));
    expect(seen.size).toBe(PLATES.length - 1);
    expect(seen.has(3)).toBe(false);
  });

  it("draws from the whole set when there is no usable previous plate", () => {
    for (const last of [-1, Number.NaN, 99, 2.5]) {
      const seen = new Set<number>();
      for (let step = 0; step < 1000; step++) seen.add(pickPlateIndex(last, PLATES.length, step / 1000));
      expect(seen.size).toBe(PLATES.length);
    }
  });

  it("handles a single-entry set", () => {
    expect(pickPlateIndex(0, 1, 0.7)).toBe(0);
  });
});

describe("SidebarEmptyState", () => {
  afterEach(() => {
    cleanup();
    vi.restoreAllMocks();
    localStorage.clear();
    useSyncedSettingsStore.setState({ settings: initialSettings });
  });

  it("shows a different quote the next time the sidebar empties out", () => {
    setBackdrop("none");
    vi.spyOn(Math, "random").mockReturnValue(0);
    render(<SidebarEmptyState filterName={null} />);
    const first = PLATES[0];
    expect(screen.getByText(`“${first.quote}”`)).toBeInTheDocument();
    expect(screen.getByText(`— ${first.source}`)).toBeInTheDocument();
    cleanup();

    // Same random draw, but plate 0 was just shown, so it must move on.
    render(<SidebarEmptyState filterName={null} />);
    expect(screen.queryByText(`“${first.quote}”`)).not.toBeInTheDocument();
    expect(screen.getByText(`“${PLATES[1].quote}”`)).toBeInTheDocument();
  });

  it("draws a subject other than Briareus beside the hundred-handed backdrop", () => {
    setBackdrop("titan");
    for (const draw of [0, 0.3, 0.6, 0.99]) {
      vi.spyOn(Math, "random").mockReturnValue(draw);
      render(<SidebarEmptyState filterName={null} />);
      const shown = PLATES.find((p) => screen.queryByText(`“${p.quote}”`));
      expect(shown).toBeDefined();
      expect(BRIAREUS_PLATE_SRCS.has(shown?.src ?? "")).toBe(false);
      cleanup();
    }
  });

  it("lets the first enabled plugin replace the plate, and restores it when the plugin goes", async () => {
    const { registry } = await import("@/contrib/registry");
    const { SIDEBAR_EMPTY_STATE_AREA } = await import("@/sdk/areas");
    const { act } = await import("@testing-library/react");
    vi.spyOn(Math, "random").mockReturnValue(0);
    const { container } = render(<SidebarEmptyState filterName={null} />);
    const plain = container.innerHTML;
    expect(container.querySelector(".cm-plate")).not.toBeNull();
    let off = () => {};
    act(() => {
      off = registry.registerMany([
        { id: "one:art", area: SIDEBAR_EMPTY_STATE_AREA, render: () => <p>first plugin art</p> },
        { id: "two:art", area: SIDEBAR_EMPTY_STATE_AREA, render: () => <p>second plugin art</p> },
      ]);
    });
    expect(screen.getByText("first plugin art")).toBeInTheDocument();
    expect(container.querySelector(".cm-plate")).toBeNull();
    expect(screen.queryByText("second plugin art")).not.toBeInTheDocument();
    act(() => off());
    expect(container.innerHTML).toBe(plain);
  });

  it("names the filtered project and offers to start an agent", () => {
    render(<SidebarEmptyState filterName="vexis" />);
    expect(screen.getByText(/Nothing running in/)).toBeInTheDocument();
    expect(screen.getByText("vexis")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Put them to work/ })).toBeInTheDocument();
  });
});
