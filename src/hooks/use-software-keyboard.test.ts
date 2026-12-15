import { describe, expect, it, vi } from "vitest";
import { createSoftwareKeyboardStore } from "./use-software-keyboard";

function fakeWindow({ coarse = true, width = 390, height = 844 } = {}) {
  const viewport = Object.assign(new EventTarget(), { width, height, scale: 1 });
  const win = Object.assign(new EventTarget(), {
    innerHeight: height,
    visualViewport: viewport as unknown as VisualViewport,
    matchMedia: (query: string) =>
      ({ matches: query === "(pointer: coarse)" && coarse }) as MediaQueryList,
    navigator: {} as Navigator,
  });
  const resize = (next: { width?: number; height?: number; innerHeight?: number; scale?: number }) => {
    Object.assign(viewport, next.width === undefined ? {} : { width: next.width });
    Object.assign(viewport, next.height === undefined ? {} : { height: next.height });
    Object.assign(viewport, next.scale === undefined ? {} : { scale: next.scale });
    if (next.innerHeight !== undefined) win.innerHeight = next.innerHeight;
    viewport.dispatchEvent(new Event("resize"));
  };
  return { win, resize };
}

describe("createSoftwareKeyboardStore", () => {
  it("ignores zero-size visual viewports as a tab suspends and resumes", () => {
    const { win, resize } = fakeWindow();
    const store = createSoftwareKeyboardStore(win);
    const listener = vi.fn();
    store.subscribe(listener);
    resize({ height: 0 });
    expect(store.getSnapshot()).toBe(false);
    resize({ height: 480 });
    resize({ width: 0, height: 844 });
    expect(store.getSnapshot()).toBe(true);
    expect(listener).toHaveBeenCalledOnce();
  });

  it("detects an Android keyboard that resizes the layout viewport too", () => {
    const { win, resize } = fakeWindow();
    const store = createSoftwareKeyboardStore(win);
    const listener = vi.fn();
    store.subscribe(listener);
    resize({ height: 500, innerHeight: 500 });
    expect(store.getSnapshot()).toBe(true);
    expect(listener).toHaveBeenCalledTimes(1);
    resize({ height: 844, innerHeight: 844 });
    expect(store.getSnapshot()).toBe(false);
  });

  it("detects an iOS keyboard that only shrinks the visual viewport", () => {
    const { win, resize } = fakeWindow();
    const store = createSoftwareKeyboardStore(win);
    store.subscribe(() => {});
    resize({ height: 480 });
    expect(store.getSnapshot()).toBe(true);
  });

  it.each([
    { width: 412, height: 915, typing: 480, rotated: 240 },
    { width: 915, height: 412, typing: 240, rotated: 480 },
  ])("keeps Enter safe when rotating with a keyboard up at width $width", ({ width, height, typing, rotated }) => {
    const { win, resize } = fakeWindow({ width, height });
    const store = createSoftwareKeyboardStore(win);
    const listener = vi.fn();
    store.subscribe(listener);
    resize({ height: typing, innerHeight: typing });
    resize({ width: height, height: rotated, innerHeight: rotated });
    expect(store.getSnapshot()).toBe(true);
    expect(listener).toHaveBeenCalledOnce();
    resize({ height: width - 60, innerHeight: width - 60 });
    expect(store.getSnapshot()).toBe(false);
    expect(listener).toHaveBeenCalledTimes(2);
  });

  it("does not mistake an unrelated split-screen resize for a rotation", () => {
    const { win, resize } = fakeWindow({ width: 900, height: 1200 });
    const store = createSoftwareKeyboardStore(win);
    store.subscribe(() => {});
    resize({ height: 600, innerHeight: 600 });
    resize({ width: 500, height: 600, innerHeight: 600 });
    expect(store.getSnapshot()).toBe(false);
  });

  it("ignores URL-bar sized changes, pinch zoom and rotation", () => {
    const { win, resize } = fakeWindow();
    const store = createSoftwareKeyboardStore(win);
    store.subscribe(() => {});
    resize({ height: 760, innerHeight: 760 });
    expect(store.getSnapshot()).toBe(false);
    resize({ height: 300, scale: 2 });
    expect(store.getSnapshot()).toBe(false);
    resize({ width: 844, height: 390, innerHeight: 390, scale: 1 });
    expect(store.getSnapshot()).toBe(false);
    // Back in portrait the earlier full height is still the reference.
    resize({ width: 390, height: 500, innerHeight: 500 });
    expect(store.getSnapshot()).toBe(true);
  });

  it("never reports a keyboard for a fine pointer", () => {
    const { win, resize } = fakeWindow({ coarse: false });
    const store = createSoftwareKeyboardStore(win);
    store.subscribe(() => {});
    resize({ height: 400 });
    expect(store.getSnapshot()).toBe(false);
  });

  it("prefers VirtualKeyboard geometry when the browser reports it", () => {
    const { win, resize } = fakeWindow();
    const virtualKeyboard = Object.assign(new EventTarget(), {
      overlaysContent: false,
      boundingRect: { height: 0 },
    });
    Object.assign(win.navigator, { virtualKeyboard });
    const store = createSoftwareKeyboardStore(win);
    store.subscribe(() => {});
    virtualKeyboard.boundingRect = { height: 320 };
    virtualKeyboard.dispatchEvent(new Event("geometrychange"));
    expect(store.getSnapshot()).toBe(true);
    virtualKeyboard.overlaysContent = true;
    virtualKeyboard.boundingRect = { height: 0 };
    resize({ height: 400 });
    expect(store.getSnapshot()).toBe(false);
  });
});
