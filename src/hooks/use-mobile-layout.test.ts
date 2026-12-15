import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { mobileLayoutAvailable, useMobileLayout, useMobileViewport } from "./use-mobile-layout";

beforeEach(() => {
  delete (window as unknown as Record<string, unknown>).__TAURI_INTERNALS__;
  delete (window as unknown as Record<string, unknown>).__CODEMUX_REMOTE__;
  delete document.documentElement.dataset.browserClient;
  vi.stubGlobal("matchMedia", () => ({
    matches: true,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
});
afterEach(() => vi.unstubAllGlobals());
it("keeps a narrow native desktop window on desktop UI", () => {
  vi.stubGlobal("__TAURI_INTERNALS__", {});
  expect(mobileLayoutAvailable()).toBe(false);
  vi.stubGlobal("__CODEMUX_REMOTE__", true);
  expect(mobileLayoutAvailable()).toBe(true);
});

it("shares the touch layout query and tracks input changes across tablet rotation", () => {
  const media = Object.assign(new EventTarget(), { matches: true });
  const match = vi.fn(() => media);
  vi.stubGlobal("matchMedia", match);
  const start = vi.spyOn(media, "addEventListener");
  const stop = vi.spyOn(media, "removeEventListener");
  const first = renderHook(useMobileLayout);
  const second = renderHook(useMobileLayout);
  expect(match).toHaveBeenCalledWith(
    "(max-width: 1023px), (pointer: coarse) and (hover: none) and (max-width: 1376px)",
  );
  expect(first.result.current).toBe(true);
  expect(start).toHaveBeenCalledOnce();
  match.mockClear();
  act(() => {
    media.matches = false;
    media.dispatchEvent(new Event("change"));
  });
  expect(first.result.current).toBe(false);
  expect(second.result.current).toBe(false);
  expect(match).not.toHaveBeenCalled();
  first.unmount();
  expect(stop).not.toHaveBeenCalled();
  second.unmount();
  expect(stop).toHaveBeenCalledOnce();
});
it("tracks the keyboard viewport once per frame, ignores pinch zoom, and cleans up on unmount", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const flush = () => act(() => frames.splice(0).forEach((callback) => callback(0)));
  const viewport = Object.assign(new EventTarget(), {
    width: 390,
    height: 844,
    offsetTop: 0,
    scale: 1,
  });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", 844);
  const root = document.documentElement;
  const { unmount } = renderHook(useMobileViewport);
  expect(root.style.getPropertyValue("--mobile-height")).toBe("844px");
  expect(root.dataset.keyboard).toBe("false");
  act(() => {
    viewport.height = 450;
    viewport.offsetTop = 30;
    viewport.dispatchEvent(new Event("resize"));
    viewport.dispatchEvent(new Event("scroll"));
  });
  // The resize and the iOS viewport scroll share one frame.
  expect(frames).toHaveLength(1);
  flush();
  expect(root.dataset.keyboard).toBe("true");
  expect(root.style.getPropertyValue("--mobile-height")).toBe("450px");
  expect(root.style.getPropertyValue("--mobile-top")).toBe("30px");
  act(() => {
    viewport.scale = 2;
    viewport.height = 200;
    viewport.dispatchEvent(new Event("resize"));
  });
  flush();
  expect(root.style.getPropertyValue("--mobile-height")).toBe("450px");
  expect(root.hasAttribute("data-short-viewport")).toBe(false);
  act(() => {
    viewport.scale = 1;
    viewport.height = 0;
    viewport.dispatchEvent(new Event("resize"));
  });
  flush();
  expect(root.style.getPropertyValue("--mobile-height")).toBe("450px");
  act(() => {
    viewport.height = 125;
    viewport.dispatchEvent(new Event("resize"));
  });
  flush();
  expect(root.hasAttribute("data-short-viewport")).toBe(true);
  act(() => {
    viewport.height = 844;
    viewport.offsetTop = 0;
    window.dispatchEvent(new Event("pageshow"));
  });
  flush();
  expect(root.style.getPropertyValue("--mobile-height")).toBe("844px");
  expect(root.style.getPropertyValue("--mobile-top")).toBe("0px");
  expect(root.hasAttribute("data-short-viewport")).toBe(false);
  expect(root.dataset.keyboard).toBe("false");
  unmount();
  expect(root.dataset.mobile).toBeUndefined();
  expect(root.style.getPropertyValue("--mobile-height")).toBe("");
});

it("reveals a newly obscured field once, leaving manual scrolling and pinch zoom alone", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const flush = () => act(() => frames.splice(0).forEach((callback) => callback(0)));
  const viewport = Object.assign(new EventTarget(), { width: 320, height: 568, offsetTop: 0, scale: 1 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", 568);
  const field = document.createElement("input");
  field.getBoundingClientRect = () => new DOMRect(8, 320, 280, 46);
  field.scrollIntoView = vi.fn();
  document.body.appendChild(field);
  const { unmount } = renderHook(useMobileViewport);
  try {
    field.focus();
    viewport.height = 255;
    viewport.dispatchEvent(new Event("resize"));
    flush();
    flush();
    expect(field.scrollIntoView).toHaveBeenCalledOnce();
    viewport.dispatchEvent(new Event("scroll"));
    flush();
    flush();
    viewport.scale = 1.5;
    viewport.dispatchEvent(new Event("resize"));
    flush();
    flush();
    expect(field.scrollIntoView).toHaveBeenCalledOnce();
  } finally {
    unmount();
    field.remove();
  }
});

it("reveals fields clipped by a nested form and keeps a draft's last line in view", () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal("requestAnimationFrame", (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal("cancelAnimationFrame", () => {});
  const flush = () => act(() => frames.splice(0).forEach((callback) => callback(0)));
  const viewport = Object.assign(new EventTarget(), { width: 375, height: 740, offsetTop: 0, scale: 1 });
  vi.stubGlobal("visualViewport", viewport);
  vi.stubGlobal("innerHeight", 740);
  const form = document.createElement("form");
  form.style.overflowY = "auto";
  form.getBoundingClientRect = () => new DOMRect(0, 60, 375, 140);
  const field = document.createElement("input");
  field.getBoundingClientRect = () => new DOMRect(8, 180, 320, 46);
  field.scrollIntoView = vi.fn();
  const draft = document.createElement("textarea");
  draft.dataset.composerInput = "true";
  draft.value = "a long draft";
  Object.defineProperty(draft, "scrollHeight", { value: 190 });
  form.append(field, draft);
  document.body.appendChild(form);
  const { unmount } = renderHook(useMobileViewport);
  try {
    field.focus();
    viewport.height = 330;
    viewport.dispatchEvent(new Event("resize"));
    flush();
    flush();
    expect(field.scrollIntoView).toHaveBeenCalledOnce();
    draft.focus();
    flush();
    expect(draft.scrollTop).toBe(190);
    draft.setSelectionRange(2, 5);
    draft.scrollTop = 42;
    viewport.height = 300;
    viewport.dispatchEvent(new Event("resize"));
    flush();
    flush();
    expect(draft.scrollTop).toBe(42);
  } finally {
    unmount();
    form.remove();
  }
});
