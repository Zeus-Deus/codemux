/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it } from "vitest";
import { act, cleanup, renderHook, waitFor } from "@testing-library/react";

import { useSidebarGapWidth } from "./use-sidebar-gap-width";

afterEach(() => {
  cleanup();
  document.body.innerHTML = "";
});

describe("useSidebarGapWidth", () => {
  it("falls back to SidebarProvider's own default width (256px) when no sidebar-gap node exists", () => {
    const { result } = renderHook(() => useSidebarGapWidth());
    expect(result.current).toBe(256);
  });

  it("measures the live sidebar-gap element on mount and tracks ResizeObserver updates", () => {
    const gap = document.createElement("div");
    gap.setAttribute("data-slot", "sidebar-gap");
    gap.getBoundingClientRect = () => ({ width: 300 }) as DOMRect;
    document.body.appendChild(gap);

    let observedCallback: ResizeObserverCallback | null = null;
    let observedTarget: Element | null = null;
    class FakeResizeObserver {
      constructor(cb: ResizeObserverCallback) {
        observedCallback = cb;
      }
      observe(el: Element) {
        observedTarget = el;
      }
      unobserve() {}
      disconnect() {}
    }
    const originalRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver =
      FakeResizeObserver as unknown as typeof ResizeObserver;

    try {
      const { result } = renderHook(() => useSidebarGapWidth());
      expect(result.current).toBe(300);
      expect(observedTarget).toBe(gap);

      act(() => {
        observedCallback?.(
          [{ contentRect: { width: 52 } } as ResizeObserverEntry],
          {} as ResizeObserver,
        );
      });
      expect(result.current).toBe(52);
    } finally {
      globalThis.ResizeObserver = originalRO;
    }
  });

  it("falls back cleanly if the sidebar-gap node is later removed (e.g. a mobile Sheet swap)", async () => {
    const gap = document.createElement("div");
    gap.setAttribute("data-slot", "sidebar-gap");
    gap.getBoundingClientRect = () => ({ width: 300 }) as DOMRect;
    document.body.appendChild(gap);

    class FakeResizeObserver {
      observe() {}
      unobserve() {}
      disconnect() {}
    }
    const originalRO = globalThis.ResizeObserver;
    globalThis.ResizeObserver =
      FakeResizeObserver as unknown as typeof ResizeObserver;

    try {
      const { result } = renderHook(() => useSidebarGapWidth());
      expect(result.current).toBe(300);

      act(() => {
        gap.remove();
      });
      await waitFor(() => expect(result.current).toBe(256));
    } finally {
      globalThis.ResizeObserver = originalRO;
    }
  });
});
