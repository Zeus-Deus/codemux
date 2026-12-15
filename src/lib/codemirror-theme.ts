import { EditorView } from "@codemirror/view";
import { HighlightStyle, syntaxHighlighting } from "@codemirror/language";
import { tags } from "@lezer/highlight";
import type { Extension } from "@codemirror/state";
import type { ThemeColors } from "@/tauri/types";
import { schemeForBackground, type ThemeScheme } from "@/lib/themes";

type ThemeSpec = { [propOrSelector: string]: string | number | ThemeSpec | null };

function wash(scheme: ThemeScheme, strength: number): string {
  return scheme === "dark"
    ? `color-mix(in srgb, var(--accent) ${strength}%, transparent)`
    : `color-mix(in srgb, var(--foreground) ${Math.round(strength * 0.28)}%, transparent)`;
}

/**
 * Structural/chrome colors use CSS variables (same source as terminal panes)
 * so the editor background always matches the rest of the app.
 * Syntax highlighting uses ThemeColors ANSI palette for token colors.
 *
 * Split out from the extension so the selection contract below can be asserted
 * in tests without mounting an editor.
 */
export function buildEditorThemeSpec(theme: ThemeColors): Record<string, ThemeSpec> {
  const scheme = schemeForBackground(theme.background);
  const selection =
    scheme === "dark"
      ? "var(--accent)"
      : "color-mix(in srgb, var(--foreground) 16%, var(--background))";
  return {
    "&": {
      backgroundColor: "var(--background)",
      color: "var(--foreground)",
    },
    ".cm-content": {
      caretColor: "var(--sidebar-primary)",
      fontFamily: "var(--font-mono)",
      fontSize: "var(--font-size-code, 13px)",
      lineHeight: "1.6",
    },
    ".cm-cursor, .cm-dropCursor": {
      borderLeftColor: "var(--sidebar-primary)",
    },
    /*
     * Two keys, and both are deliberately over-qualified. CodeMirror's own
     * base theme paints the focused layer through
     * `&light.cm-focused > .cm-scroller > .cm-selectionLayer
     * .cm-selectionBackground` — five classes — so the obvious
     * `&.cm-focused .cm-selectionBackground` loses on specificity and the
     * editor silently keeps CodeMirror's stock lilac (light) or slate (dark)
     * instead of the palette's colour. `&.cm-editor` adds the class the
     * editor root always carries, which settles both rules on specificity
     * rather than on stylesheet order.
     */
    "&.cm-editor .cm-selectionBackground": {
      backgroundColor: selection,
    },
    "&.cm-editor.cm-focused > .cm-scroller > .cm-selectionLayer .cm-selectionBackground": {
      backgroundColor: selection,
    },
    /*
     * Document lines opt out of the app's `:root::selection` foreground.
     * `drawSelection()` paints the selection itself (`.cm-selectionBackground`
     * above) and hides the native highlight by resetting only its
     * *background*; the foreground would otherwise inherit down from the root
     * contract and render selected code as dark ink on the accent fill.
     * `currentColor` in a highlight pseudo resolves to the originating text's
     * color, so selected code keeps its syntax highlighting. Scoped to
     * `.cm-line` — the editor's own chrome (search panel inputs, tooltips)
     * uses real native selection and keeps the app-wide pair.
     */
    ".cm-line": {
      "&::selection, & ::selection": {
        color: "currentColor",
      },
    },
    ".cm-activeLine": {
      backgroundColor: wash(scheme, 15),
    },
    ".cm-gutters": {
      backgroundColor: "var(--background)",
      color: "var(--muted-foreground)",
      borderRight: "none",
    },
    ".cm-activeLineGutter": {
      backgroundColor: wash(scheme, 15),
      color: "var(--foreground)",
    },
    ".cm-lineNumbers .cm-gutterElement": {
      padding: "0 8px 0 16px",
      minWidth: "3em",
    },
    ".cm-foldPlaceholder": {
      backgroundColor: "transparent",
      border: "none",
      color: "var(--muted-foreground)",
    },
    ".cm-tooltip": {
      backgroundColor: "var(--card)",
      color: "var(--foreground)",
      border: "1px solid var(--border)",
    },
    ".cm-panels": {
      backgroundColor: "var(--card)",
      color: "var(--foreground)",
    },
    ".cm-panels.cm-panels-top": {
      borderBottom: "1px solid var(--border)",
    },
    ".cm-searchMatch": {
      backgroundColor: `${theme.color3}30`,
    },
    ".cm-searchMatch.cm-searchMatch-selected": {
      backgroundColor: `${theme.color3}60`,
    },
  };
}

export function buildEditorTheme(theme: ThemeColors): Extension[] {
  const scheme = schemeForBackground(theme.background);
  const editorTheme = EditorView.theme(buildEditorThemeSpec(theme), {
    dark: scheme === "dark",
  });

  const highlighting = syntaxHighlighting(
    HighlightStyle.define([
      { tag: [tags.keyword, tags.operatorKeyword, tags.modifier], color: theme.color5 },
      { tag: [tags.comment, tags.lineComment, tags.blockComment], color: theme.color8, fontStyle: "italic" },
      { tag: [tags.string, tags.special(tags.string)], color: theme.color2 },
      { tag: [tags.number, tags.integer, tags.float], color: theme.color3 },
      { tag: [tags.function(tags.variableName), tags.function(tags.propertyName)], color: theme.color4 },
      { tag: [tags.typeName, tags.className, tags.namespace], color: theme.color6 },
      { tag: [tags.operator, tags.punctuation], color: theme.color1 },
      { tag: [tags.bool, tags.null, tags.atom], color: theme.color3 },
      { tag: [tags.propertyName], color: theme.color4 },
      { tag: [tags.variableName], color: theme.foreground },
      { tag: [tags.meta, tags.annotation], color: theme.color11 },
      { tag: [tags.tagName], color: theme.color1 },
      { tag: [tags.attributeName], color: theme.color3 },
      { tag: [tags.heading], color: theme.color4, fontWeight: "bold" },
      { tag: [tags.link, tags.url], color: theme.color6, textDecoration: "underline" },
    ]),
  );

  return [editorTheme, highlighting];
}
