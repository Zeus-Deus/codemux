import { afterEach, describe, expect, it } from "vitest";
import { act, render } from "@testing-library/react";
import { useSyncedSettingsStore } from "@/stores/synced-settings-store";
import type { AppBackdropChoice } from "@/tauri/types";
import { AppBackdrop } from "./app-backdrop";

const initial = useSyncedSettingsStore.getState().settings;

function setBackdrop(backdrop: AppBackdropChoice | undefined) {
  useSyncedSettingsStore.setState({
    settings: { ...initial, appearance: { ...initial.appearance, backdrop } },
  });
}

afterEach(() => {
  useSyncedSettingsStore.setState({ settings: initial });
});

describe("AppBackdrop", () => {
  it("draws the plate and clears the workspace surfaces by default", () => {
    setBackdrop(undefined);
    const { container } = render(<AppBackdrop />);
    expect(container.querySelector("[data-app-backdrop='titan']")).not.toBeNull();
    expect(document.documentElement.classList.contains("cm-backdrop")).toBe(true);
  });

  it("leaves no layer and no surface override when set to None", () => {
    setBackdrop("titan");
    const { container } = render(<AppBackdrop />);
    act(() => setBackdrop("none"));
    expect(container.querySelector("[data-app-backdrop]")).toBeNull();
    expect(document.documentElement.classList.contains("cm-backdrop")).toBe(false);
  });
});
