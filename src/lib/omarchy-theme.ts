import type { ThemeColors } from "@/tauri/types";
import {
  ANSI_SLOTS,
  contrastRatio,
  type AnsiPalette,
  type ThemeDefinition,
} from "./themes";

export const OMARCHY_THEME_ID = "omarchy";
export const THEME_SOURCE_KEY = "appearance.theme_source";
export type ThemeSource = "manual" | "omarchy";

export interface OmarchySurfaces {
  dark_background?: string | null;
  selection?: string | null;
  muted?: string | null;
}

export interface OmarchyTheme {
  name: string;
  scheme: "dark" | "light";
  colors: ThemeColors;
  surfaces?: OmarchySurfaces;
}

export function initialThemeSource(options: {
  savedSource: string | undefined;
  hasPreviousTheme: boolean;
  manualThemeId: string;
  legacyPalette: string | undefined;
  available: boolean;
}): ThemeSource {
  if (options.savedSource === "omarchy" || options.savedSource === "manual") return options.savedSource;
  const untouched = ["default", "system", "dark"].includes(options.manualThemeId);
  return options.available && untouched && !options.hasPreviousTheme && !options.legacyPalette
    ? "omarchy" : "manual";
}

function mix(a: string, b: string, fraction: number): string {
  const channels = [1, 3, 5].map((offset) => {
    const x = Number.parseInt(a.slice(offset, offset + 2), 16);
    const y = Number.parseInt(b.slice(offset, offset + 2), 16);
    return Math.round(x + (y - x) * fraction).toString(16).padStart(2, "0");
  });
  return `#${channels.join("")}`;
}

function readable(background: string, preferred: string): string {
  if (contrastRatio(background, preferred) >= 4.5) return preferred;
  return contrastRatio(background, "#ffffff") > contrastRatio(background, "#000000") ? "#ffffff" : "#000000";
}

function readableOn(surfaces: string[], preferred: string, ink: string): string {
  for (let step = 0; step <= 10; step++) {
    const candidate = mix(preferred, ink, step / 10);
    if (surfaces.every((surface) => contrastRatio(surface, candidate) >= 4.5)) return candidate;
  }
  return readable(surfaces[0], ink);
}

export function omarchyToTheme({ name, scheme, colors: c }: OmarchyTheme): ThemeDefinition {
  const background = c.background;
  const foreground = readable(background, c.foreground);
  const tone = (fraction: number) => mix(background, foreground, fraction);
  const card = tone(0.04);
  const popover = background;
  const muted = tone(0.06);
  const secondary = tone(0.08);
  const border = tone(0.12);
  const accent = tone(0.18);
  const input = tone(0.4);
  const sidebar = background;
  const sidebarForeground = foreground;
  const sidebarBorder = border;
  const sidebarAccent = accent;
  const mutedForeground = readableOn([background, sidebar], mix(background, foreground, 0.72), foreground);
  const primaryForeground = readable(c.accent, background);
  const ansi = Object.fromEntries(ANSI_SLOTS.map((slot, i) => [slot, c[`color${i}` as keyof ThemeColors]])) as unknown as AnsiPalette;
  return {
    id: OMARCHY_THEME_ID,
    label: `Omarchy · ${name}`,
    scheme,
    ansi,
    terminal: { cursor: c.cursor, selectionForeground: c.selection_foreground, selectionBackground: c.selection_background },
    roles: {
      background, foreground,
      card, cardForeground: readable(card, foreground),
      popover, popoverForeground: readable(popover, foreground),
      primary: c.accent, primaryForeground,
      secondary, secondaryForeground: readable(secondary, foreground),
      muted, mutedForeground,
      accent, accentForeground: readable(accent, foreground),
      border, input, ring: c.accent,
      sidebar, sidebarForeground,
      sidebarPrimary: c.accent, sidebarPrimaryForeground: primaryForeground,
      sidebarAccent, sidebarAccentForeground: readable(sidebarAccent, sidebarForeground),
      sidebarBorder, sidebarRing: c.accent, brandAccent: c.accent,
    },
  };
}
