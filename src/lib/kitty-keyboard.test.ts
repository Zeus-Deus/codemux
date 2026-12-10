import { describe, it, expect } from "vitest";
import {
  KITTY_FUNCTIONAL_KEYS,
  BACKSPACE_CODEPOINT,
  csiUModifier,
  csiUSequence,
  scanKittySequences,
  applyKittyStack,
  kittyFlags,
} from "./kitty-keyboard";

// ── CSI u encoding ──

describe("csiUSequence", () => {
  it.each([
    ["Shift+Enter", 13, 2, "\x1b[13;2u"],
    ["Ctrl+Enter", 13, 5, "\x1b[13;5u"],
    ["Alt+Enter", 13, 3, "\x1b[13;3u"],
    ["Ctrl+Shift+Enter", 13, 6, "\x1b[13;6u"],
    ["Ctrl+Shift+Tab", 9, 6, "\x1b[9;6u"],
    ["Ctrl+Space", 32, 5, "\x1b[32;5u"],
    ["Ctrl+Backspace", BACKSPACE_CODEPOINT, 5, "\x1b[127;5u"],
  ])("%s → %j", (_name, codepoint, mod, expected) => {
    expect(csiUSequence(codepoint, mod)).toBe(expected);
  });
});

// ── Modifier encoding ──

describe("csiUModifier", () => {
  const mod = (o: Partial<Record<"shiftKey" | "altKey" | "ctrlKey" | "metaKey", boolean>>) =>
    csiUModifier({ shiftKey: false, altKey: false, ctrlKey: false, metaKey: false, ...o });

  // 1 with no modifiers is what keeps plain Enter out of CSI u: the handler
  // only encodes when mod > 1, whatever the kitty level.
  it.each([
    ["none", {}, 1],
    ["Shift", { shiftKey: true }, 2],
    ["Alt", { altKey: true }, 3],
    ["Alt+Shift", { altKey: true, shiftKey: true }, 4],
    ["Ctrl", { ctrlKey: true }, 5],
    ["Ctrl+Shift", { ctrlKey: true, shiftKey: true }, 6],
    ["Ctrl+Alt", { ctrlKey: true, altKey: true }, 7],
    ["Ctrl+Alt+Shift", { ctrlKey: true, altKey: true, shiftKey: true }, 8],
    ["Meta (super)", { metaKey: true }, 9],
  ])("%s → %i", (_name, keys, expected) => {
    expect(mod(keys)).toBe(expected);
  });
});

// ── Kitty stack management ──

describe("applyKittyStack / kittyFlags", () => {
  it.each([
    ["push >1u", [], [1], 0, false, [1]],
    ["push >3u keeps 3, not 1", [], [3], 0, false, [3]],
    ["pop returns to the previous level", [1], [], 1, false, []],
    ["double push then single pop → first push", [], [1, 3], 1, false, [1]],
    ["pop on an empty stack stays empty", [], [], 1, false, []],
    ["reset clears the entire stack", [1, 3], [], 0, true, []],
    ["reset then push applies the push after reset", [1, 3], [5], 0, true, [5]],
  ] as const)("%s", (_name, stack, pushes, pops, reset, expected) => {
    const top: readonly number[] = expected;
    const next = applyKittyStack([...stack], [...pushes], pops, reset);
    expect(next).toEqual(expected);
    expect(kittyFlags(next)).toBe(top[top.length - 1] ?? 0);
  });

  it("a DA query from the PTY resets the level to 0", () => {
    for (const query of ["\x1b[c", "\x1b[>c"]) {
      const scan = scanKittySequences(query);
      const next = applyKittyStack([1, 3], scan.pushValues, scan.popCount, scan.hasDAQuery);
      expect(kittyFlags(next)).toBe(0);
    }
  });
});

// ── Sequence scanning ──

describe("scanKittySequences", () => {
  it("detects the Kitty query but not a query response", () => {
    expect(scanKittySequences("\x1b[?u").hasQuery).toBe(true);
    expect(scanKittySequences("\x1b[?1u").hasQuery).toBe(false);
  });

  it("extracts push flag values, several per chunk", () => {
    expect(scanKittySequences("\x1b[>1u").pushValues).toEqual([1]);
    expect(scanKittySequences("\x1b[>1u\x1b[>3u").pushValues).toEqual([1, 3]);
  });

  it.each([
    ["\x1b[<u", 1],
    ["\x1b[<u\x1b[<u", 2],
    ["\x1b[<3u", 3],
    ["\x1b[<u\x1b[<2u", 3],
  ])("counts pops in %j as %i", (input, expected) => {
    expect(scanKittySequences(input).popCount).toBe(expected);
  });

  it.each([
    ["DA1", "\x1b[c", true],
    ["DA2", "\x1b[>c", true],
    ["DA1 with explicit 0", "\x1b[0c", true],
    ["CUF (not a DA query)", "\x1b[123c", false],
  ])("%s %j → hasDAQuery %s", (_name, input, expected) => {
    expect(scanKittySequences(input).hasDAQuery).toBe(expected);
  });

  it("returns an empty result for plain text", () => {
    expect(scanKittySequences("hello world")).toMatchObject({
      hasQuery: false,
      pushValues: [],
      popCount: 0,
      hasDAQuery: false,
    });
  });
});

// ── App shortcut priority ──

describe("KITTY_FUNCTIONAL_KEYS", () => {
  // Exactly these four: letter keys must stay out so Ctrl+K stays an app
  // shortcut and Ctrl+C stays an interrupt. Backspace is the one the handler
  // gates behind kittyLevel > 0 (Ctrl+Backspace falls through to
  // backward-kill-word at level 0).
  it("maps exactly Enter, Tab, Backspace and Space to their codepoints", () => {
    expect(Object.fromEntries(KITTY_FUNCTIONAL_KEYS)).toEqual({
      Enter: 13,
      Tab: 9,
      Backspace: BACKSPACE_CODEPOINT,
      " ": 32,
    });
    expect(BACKSPACE_CODEPOINT).toBe(127);
  });
});
