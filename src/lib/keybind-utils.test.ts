import { describe, it, expect } from "vitest";
import {
  normalizeKeyCombo,
  parseKeyCombo,
  matchesKeyCombo,
  isModifierOnly,
  modEnterLabel,
} from "./keybind-utils";

describe("modEnterLabel", () => {
  it("names the Command key only on macOS", () => {
    expect(modEnterLabel("MacIntel")).toBe("⌘↵");
    expect(modEnterLabel("Linux x86_64")).toBe("Ctrl+↵");
    expect(modEnterLabel("Win32")).toBe("Ctrl+↵");
  });
});

function fakeEvent(overrides: Partial<KeyboardEvent>): KeyboardEvent {
  return {
    key: "",
    ctrlKey: false,
    shiftKey: false,
    altKey: false,
    metaKey: false,
    ...overrides,
  } as KeyboardEvent;
}

describe("normalizeKeyCombo", () => {
  it.each([
    [{ ctrlKey: true, key: "k" }, "Ctrl+K"],
    [{ ctrlKey: true, shiftKey: true, key: "D" }, "Ctrl+Shift+D"],
    [{ ctrlKey: true, key: "1" }, "Ctrl+1"],
    [{ key: "Escape" }, "Escape"],
    [{ ctrlKey: true, key: "]" }, "Ctrl+]"],
    [{ ctrlKey: true, key: "[" }, "Ctrl+["],
    [{ ctrlKey: true, key: "Backspace" }, "Ctrl+Backspace"],
    // Modifiers in alphabetical order.
    [{ altKey: true, ctrlKey: true, shiftKey: true, key: "X" }, "Alt+Ctrl+Shift+X"],
    [{ ctrlKey: true, key: " " }, "Ctrl+Space"],
    // Modifier-only presses produce no combo.
    [{ key: "Control", ctrlKey: true }, ""],
    [{ key: "Shift", shiftKey: true }, ""],
    [{ key: "Alt", altKey: true }, ""],
  ] as [Partial<KeyboardEvent>, string][])("%j → %j", (event, expected) => {
    expect(normalizeKeyCombo(fakeEvent(event))).toBe(expected);
  });
});

describe("parseKeyCombo", () => {
  it.each([
    ["Ctrl+K", { alt: false, ctrl: true, shift: false, key: "K" }],
    ["Ctrl+Shift+D", { alt: false, ctrl: true, shift: true, key: "D" }],
    ["Escape", { alt: false, ctrl: false, shift: false, key: "Escape" }],
    ["Alt+Ctrl+Shift+X", { alt: true, ctrl: true, shift: true, key: "X" }],
    // "+" is both the modifier delimiter and a valid key — splitting on "+"
    // dropped the key entirely.
    ["+", { alt: false, ctrl: false, shift: false, key: "+" }],
    ["Ctrl++", { alt: false, ctrl: true, shift: false, key: "+" }],
    ["Ctrl+Shift++", { alt: false, ctrl: true, shift: true, key: "+" }],
  ])("parses %j", (combo, expected) => {
    expect(parseKeyCombo(combo)).toEqual(expected);
  });
});

describe("matchesKeyCombo", () => {
  it.each([
    [{ ctrlKey: true, key: "k" }, "Ctrl+K", true],
    [{ ctrlKey: true, shiftKey: true, key: "k" }, "Ctrl+K", false],
    [{ ctrlKey: true, key: "j" }, "Ctrl+K", false],
    [{ key: "Escape" }, "Escape", true],
    [{ ctrlKey: true, key: "Backspace" }, "Ctrl+Backspace", true],
    [{ key: "a" }, "", false],
    [{ key: "+" }, "+", true],
  ] as [Partial<KeyboardEvent>, string, boolean][])("%j against %j → %s", (event, combo, expected) => {
    expect(matchesKeyCombo(fakeEvent(event), combo)).toBe(expected);
  });

  it("round-trips a '+' key binding (e.g. zoom in)", () => {
    const ev = fakeEvent({ ctrlKey: true, key: "+" });
    // The producer encodes Ctrl + "+" as "Ctrl++"; the matcher must accept it.
    expect(normalizeKeyCombo(ev)).toBe("Ctrl++");
    expect(matchesKeyCombo(ev, "Ctrl++")).toBe(true);
  });
});

describe("isModifierOnly", () => {
  it.each([["Control", true], ["Shift", true], ["a", false], ["Escape", false]])(
    "%s → %s",
    (key, expected) => {
      expect(isModifierOnly(fakeEvent({ key }))).toBe(expected);
    },
  );
});
