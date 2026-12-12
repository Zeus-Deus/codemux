import { describe, expect, it } from "vitest";
import { initialThemeSource, omarchyToTheme } from "./omarchy-theme";
import { fallbackTheme } from "@/hooks/use-theme-colors";
import { applyTheme, contrastRatio, hexToOklch, parseCustomTheme, serializeTheme, themeToSyntaxColors } from "./themes";

it("follows a detected desktop on first launch, but preserves explicit and existing choices", () => {
  const fresh = { available: true, savedSource: undefined, hasPreviousTheme: false, manualThemeId: "default", legacyPalette: undefined };
  expect(initialThemeSource(fresh)).toBe("omarchy");
  expect(initialThemeSource({ ...fresh, available: false })).toBe("manual");
  expect(initialThemeSource({ ...fresh, savedSource: "manual" })).toBe("manual");
  expect(initialThemeSource({ ...fresh, hasPreviousTheme: true })).toBe("manual");
  expect(initialThemeSource({ ...fresh, manualThemeId: "ember" })).toBe("manual");
  expect(initialThemeSource({ ...fresh, legacyPalette: "warm" })).toBe("manual");
  expect(initialThemeSource({ ...fresh, savedSource: "omarchy", available: false })).toBe("omarchy");
});

describe.each(["dark", "light"] as const)("%s Omarchy palette", (scheme) => {
  it("maps the real palette to readable shell roles and keeps terminal ANSI colors", () => {
    const colors = { ...fallbackTheme, background: scheme === "light" ? "#eff1f5" : "#1a1b26", foreground: scheme === "light" ? "#4c4f69" : "#c0caf5", accent: "#1e66f5" };
    const theme = omarchyToTheme({ name: "Tokyo Night", scheme, colors });
    expect(theme.scheme).toBe(scheme);
    expect(theme.roles.background).toBe(colors.background);
    expect(theme.roles.foreground).toBe(colors.foreground);
    expect(theme.ansi.red).toBe(colors.color1);
    expect(contrastRatio(theme.roles.mutedForeground, theme.roles.background)).toBeGreaterThanOrEqual(4.5);
    expect(contrastRatio(theme.roles.primaryForeground, theme.roles.primary)).toBeGreaterThanOrEqual(4.5);
    // Hairlines stay visible on the surface they sit on, whichever way the sidebar recesses.
    expect(contrastRatio(theme.roles.border, theme.roles.background)).toBeGreaterThan(1.1);
    expect(contrastRatio(theme.roles.sidebarBorder, theme.roles.sidebar)).toBeGreaterThan(1.1);
    applyTheme(theme, { animate: false });
    expect(document.documentElement.classList.contains("dark")).toBe(scheme === "dark");
    expect(document.documentElement.style.colorScheme).toBe(scheme);
    const copy = parseCustomTheme(JSON.parse(serializeTheme({ ...theme, id: "custom-omarchy-copy" })));
    expect(copy?.scheme).toBe(scheme);
    expect(copy?.roles).toEqual(theme.roles);
  });
});

it("layers the shell on Omarchy's shell control ladder", () => {
  // Starship, with the values Omarchy's themed templates render for it.
  const colors = { ...fallbackTheme, background: "#1c1c1e", foreground: "#f5f5f7", accent: "#ff9f0a" };
  const { roles } = omarchyToTheme({ name: "Starship", scheme: "dark", colors });
  expect(roles.popover).toBe("#1c1c1e"); // surfaceOverlay
  expect(roles.sidebar).toBe("#1c1c1e"); // sidebar
  expect(roles.card).toBe("#252527"); // surfaceRaised
  expect(roles.secondary).toBe("#2d2d2f"); // secondary, row hover
  expect(roles.border).toBe("#363638"); // border
  expect(roles.sidebarBorder).toBe("#363638"); // sidebarBorder
  expect(roles.accent).toBe("#434345"); // highlighted and selected rows
  expect(roles.sidebarAccent).toBe("#434345"); // sidebarRowSelected
  expect(roles.input).toBe("#737375"); // input
  for (const surface of [roles.background, roles.sidebar]) {
    expect(contrastRatio(roles.mutedForeground, surface)).toBeGreaterThanOrEqual(4.5);
  }
  expect(contrastRatio(roles.accentForeground, roles.accent)).toBeGreaterThanOrEqual(4.5);
  expect(contrastRatio(roles.sidebarAccentForeground, roles.sidebarAccent)).toBeGreaterThanOrEqual(4.5);
});

it("keeps surfaces and highlights neutral and the accent off them, as Omarchy's shell does", () => {
  // Starship: an amber accent on a graphite canvas. Menus, their highlighted
  // rows and the hover/selected fill stay graphite; amber is only the primary.
  const starship = { ...fallbackTheme, background: "#1c1c1e", foreground: "#f5f5f7", accent: "#ff9f0a" };
  const { roles } = omarchyToTheme({ name: "Starship", scheme: "dark", colors: starship });
  for (const surface of [roles.popover, roles.card, roles.muted, roles.secondary, roles.accent, roles.sidebarAccent]) {
    expect(hexToOklch(surface).C).toBeLessThan(0.01);
  }
  expect(contrastRatio(roles.popover, starship.background)).toBeLessThan(1.25);
  expect(roles.primary).toBe(starship.accent);
  expect(roles.ring).toBe(starship.accent);

  // Retro 82: a warm accent on a navy canvas keeps navy surfaces, not orange ones.
  const retro = { ...fallbackTheme, background: "#05182e", foreground: "#f6dcac", accent: "#faa968" };
  const navy = omarchyToTheme({ name: "Retro 82", scheme: "dark", colors: retro }).roles;
  const accentHue = hexToOklch(retro.accent).h;
  for (const surface of [navy.card, navy.secondary, navy.accent]) {
    expect(Math.abs(hexToOklch(surface).h - accentHue)).toBeGreaterThan(30);
  }
  expect(navy.background).toBe(retro.background);
  expect(navy.foreground).toBe(retro.foreground);
});

it("keeps Omarchy's own terminal cursor and selection", () => {
  const colors = { ...fallbackTheme, cursor: "#f6dcac", selection_foreground: "#f6dcac", selection_background: "#134e5a", color8: "#2a6b78" };
  const terminal = themeToSyntaxColors(omarchyToTheme({ name: "Retro 82", scheme: "dark", colors }));
  expect(terminal.cursor).toBe(colors.cursor);
  expect(terminal.selection_foreground).toBe(colors.selection_foreground);
  expect(terminal.selection_background).toBe(colors.selection_background);

  // An exported copy carries the pair through import.
  const theme = omarchyToTheme({ name: "Retro 82", scheme: "dark", colors });
  const imported = parseCustomTheme(JSON.parse(serializeTheme({ ...theme, id: "custom-retro-copy" })));
  expect(imported?.terminal).toEqual(theme.terminal);

  // A partial pair falls back to derived colors rather than mixing the two.
  const partial = parseCustomTheme({ ...JSON.parse(serializeTheme(theme)), terminal: { cursor: "#ffffff" } });
  expect(partial?.terminal).toBeUndefined();
});
