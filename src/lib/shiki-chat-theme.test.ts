import { describe, expect, it } from "vitest";

import { buildChatCodeThemes } from "./shiki-chat-theme";
import type { ThemeColors } from "@/tauri/types";

const palette: ThemeColors = {
  accent: "#7aa2f7",
  cursor: "#c0caf5",
  foreground: "#c0caf5",
  background: "#1a1b26",
  selection_foreground: "#c0caf5",
  selection_background: "#283457",
  color0: "#15161e",
  color1: "#f7768e",
  color2: "#9ece6a",
  color3: "#e0af68",
  color4: "#7aa2f7",
  color5: "#bb9af7",
  color6: "#7dcfff",
  color7: "#a9b1d6",
  color8: "#414868",
  color9: "#ff0000",
  color10: "#9ece6a",
  color11: "#e0af68",
  color12: "#7aa2f7",
  color13: "#bb9af7",
  color14: "#7dcfff",
  color15: "#c0caf5",
};

function foregroundFor(theme: ReturnType<typeof buildChatCodeThemes>[number], scope: string) {
  const entry = (
    theme as unknown as {
      tokenColors: { scope: string[]; settings: { foreground?: string } }[];
    }
  ).tokenColors.find((t) => t.scope.includes(scope));
  return entry?.settings.foreground;
}

describe("buildChatCodeThemes", () => {
  it("returns a light/dark pair with distinct names", () => {
    const [light, dark] = buildChatCodeThemes(palette);
    expect(light.type).toBe("light");
    expect(dark.type).toBe("dark");
    expect(light.name).not.toBe(dark.name);
  });

  it("fills both slots from the active palette so the class choice can't mismatch", () => {
    const [light, dark] = buildChatCodeThemes(palette);
    const colors = (theme: (typeof light)) => ({
      bg: (theme as { bg?: string }).bg,
      fg: (theme as { fg?: string }).fg,
      tokenColors: (theme as { tokenColors?: unknown }).tokenColors,
    });
    expect(colors(light)).toEqual(colors(dark));
  });

  it("maps token scopes to the ANSI palette, matching the editor theme", () => {
    const [theme] = buildChatCodeThemes(palette);
    expect(foregroundFor(theme, "keyword")).toBe(palette.color5);
    expect(foregroundFor(theme, "comment")).toBe(palette.color8);
    expect(foregroundFor(theme, "string")).toBe(palette.color2);
    expect(foregroundFor(theme, "constant.numeric")).toBe(palette.color3);
    expect(foregroundFor(theme, "entity.name.function")).toBe(palette.color4);
    expect(foregroundFor(theme, "entity.name.type")).toBe(palette.color6);
  });

  it("keeps the background transparent so the card surface shows through", () => {
    for (const theme of buildChatCodeThemes(palette)) {
      expect(theme.bg).toBe("transparent");
      expect(theme.fg).toBe(palette.foreground);
    }
  });

  it("italicizes comments", () => {
    const [theme] = buildChatCodeThemes(palette);
    const comment = (
      theme as unknown as {
        tokenColors: { scope: string[]; settings: { fontStyle?: string } }[];
      }
    ).tokenColors.find((t) => t.scope.includes("comment"));
    expect(comment?.settings.fontStyle).toBe("italic");
  });

  it("changes the theme name when the palette changes", () => {
    const [a] = buildChatCodeThemes(palette);
    const [b] = buildChatCodeThemes({ ...palette, color5: "#123456" });
    expect(a.name).not.toBe(b.name);
  });

  it.each([
    ["color1", "#101010"],
    ["color2", "#202020"],
    ["color3", "#303030"],
    ["color4", "#404040"],
    ["color5", "#505050"],
    ["color6", "#606060"],
    ["color8", "#808080"],
    ["color9", "#909090"],
    ["color11", "#b0b0b0"],
    ["foreground", "#fefefe"],
  ] as const)("changes the theme name when %s alone changes", (key, value) => {
    const [a] = buildChatCodeThemes(palette);
    const [b] = buildChatCodeThemes({ ...palette, [key]: value });
    expect(b.name).not.toBe(a.name);
  });

  it("is stable for an unchanged palette", () => {
    const [a] = buildChatCodeThemes(palette);
    const [b] = buildChatCodeThemes({ ...palette });
    expect(a.name).toBe(b.name);
  });
});
