# UI conventions

How Codemux looks, written down. Every token below lives in
`src/globals.css` and is theme-driven: change the palette (bundled, generated,
pasted from shadcn, imported from VS Code or the OS) and the whole app
re-skins.

The rule that makes all of it worth having: **call sites consume token names,
never raw values.** A raw `text-xs`, `#1c1e22` or `rounded-[7px]` looks right
today and then fails to move when the user changes the interface size or the
theme, which is exactly the bug class this file exists to prevent.

## Principles

1. **A box goes only around something you type into or must answer.**
   Inputs, the composer, answer and confirm choices, and floating panels
   (menu, popover, dialog, card). Everything else is text with space around
   it. No separator lines between rows. The only structural lines are column
   dividers (`border-line`).
2. **Selection and hover are soft fills**, never outlines: `bg-sel` with a
   6–7px corner.
3. **One hot colour.** `needs-you` means "needs you" and nothing else.
   Primary buttons are ink-filled. `ok` is done, passed, added; `bad` is
   failed, removed, destructive.
4. **Status is always a symbol plus a word**, from one vocabulary (below).
5. **Bright vs dim.** Things that want the person now are bright
   (`text-foreground`, weight 600). Background things are dim
   (`text-subtle-foreground`, weight 400) but still readable. Never fade text
   with opacity or an alpha; use the dimmer ink. Opacity is allowed on logos
   and badges only.
6. **Show only what applies.** A row, chip or field with nothing to say is
   not rendered. No "None", no empty placeholders, no decorative stats.
7. **Hierarchy from type, not containers.** Weights 400, 500 and 600 only.
   Sentence case everywhere. No uppercase labels, no letter-spacing tricks.
8. **Mono only for code-like things:** branch names, paths, commands, diff
   counts (`+12 −3`), PR numbers, keyboard keys.
9. **Generous but not wasteful.** 28–32px one-line rows, about 50px two-line
   rows, 8px inner padding, 24px page gutters.
10. **Keyboard is first-class.** Show the key for a menu's or dialog's primary
    action as a quiet `Kbd`. Never invent a shortcut: use the binding from the
    keybind registry.

## Colour tokens

The semantic layer maps the names the interface is designed in onto the roles
every palette already carries, so no theme needs a value of its own for any
of them.

| Meaning                         | Utility                              | Source                          |
| ------------------------------- | ------------------------------------ | ------------------------------- |
| Window and sidebar background   | `bg-sidebar`                         | theme `sidebar`                 |
| Main panel background           | `bg-background`                      | theme `background`              |
| Raised: floating panels, inputs, soft blocks | `bg-popover` (`bg-card`) | theme `popover` / `card`        |
| Selected or hovered row         | `bg-sel`                             | solved per theme (below)        |
| Soft block on the panel         | `bg-soft`                            | `popover`, solved per theme (below) |
| Hairline, column divider        | `border-line`                        | theme `border`                  |
| Stronger line: input borders, neutral chips, the float ring | `border-line-strong` | theme `input` |
| Primary ink                     | `text-foreground`                    | theme `foreground`              |
| Secondary ink                   | `text-muted-foreground`              | theme `mutedForeground`         |
| Quiet ink                       | `text-subtle-foreground`             | solved per theme, ≥ 4.5:1       |
| Needs you                       | `text-needs-you`, `bg-needs-you`     | theme `brandAccent`             |
| Ink on a needs-you fill         | `text-needs-you-foreground`          | theme `sidebarPrimaryForeground`|
| Done, passed, added             | `text-ok`                            | `--status-open`, per scheme     |
| Failed, removed, destructive    | `text-bad`                           | `--status-attention`, per scheme|
| Soft tints of the three         | `bg-needs-you-soft`, `bg-ok-soft`, `bg-bad-soft` | 14% of the tone   |

`bg-sel` has to read on every surface a row can sit on, and a palette's own
accent often does not (a white accent on a white panel, an accent equal to the
popover). `applyTheme` in `src/lib/themes.ts` therefore solves two fills per
palette, `--cm-theme-sel` from the accent so it stands off the panel *and* the
raised surface, and `--cm-theme-sidebar-sel` from the sidebar accent so it
stands off the sidebar. Inside `[data-slot="sidebar"]` `bg-sel` resolves to
the sidebar one automatically. Use `bg-sel` for both hover and selected; a
row that is selected and hovered does not get a third step.

`bg-soft` is the raised surface for a block that rests on the panel (the
person's message, a code block, a tool's input). Most palettes already raise
their popover off the canvas; one that does not (a white popover on a white
panel) gets `--cm-theme-soft` pulled toward the ink just far enough to show.

Existing tokens keep working and still have their place: the surface alpha
ladder (`bg-surface-1/2/3`) for a resting card fill on top of another fill,
`border-hairline` / `border-hairline-strong` for an alpha rule that must
survive on any fill, the `status-*` tones for the few places that still need
a hue of their own (remote host, merged PR). New code reaches for the
semantic names first.

## Type

Geist (interface) and Geist Mono (code) are bundled and are the default
families; Inter and JetBrains Mono stay bundled and selectable in Settings →
Appearance, and a saved family always wins. Instrument Serif is kept for the
brand headline on the first-run and sign-in screens only.

`@theme` in `src/globals.css`. Every step is rem, so the interface-size
setting (and its `Ctrl+=` / `Ctrl+-` shortcuts) scales the whole app.

| Token           | Size       | Use                                         |
| --------------- | ---------- | ------------------------------------------- |
| `text-micro`    | 0.625rem   | 10px — project tags, tight badge counts     |
| `text-caption`  | 0.71875rem | 11.5px — group labels, meta, time, keys     |
| `text-label`    | 0.75rem    | 12px — secondary text, row second lines     |
| `text-body-sm`  | 0.8125rem  | 13px — the UI default: rows, menus, buttons |
| `text-body`     | 0.84375rem | 13.5px — emphasised rows, titles in bars    |
| `text-body-lg`  | 0.90625rem | 14.5px — prose and text inputs              |
| `text-lead`     | 0.96875rem | 15.5px — a question put to the person       |
| `text-title`    | 1.3125rem  | 21px — the one headline on a page           |

10px is the floor. Do not use Tailwind's stock `text-xs` / `text-sm` /
`text-base`: they are fixed pixel values that ignore the interface-size
setting. Chat prose follows the conversation font size setting
(`.conversation-text`), not this scale.

Group labels (above a list, in a menu, in a settings section) are quiet
sentence-case text: `Eyebrow` in `src/components/ui/eyebrow.tsx`, which is
`text-caption font-medium text-subtle-foreground`. Use the component.

## Radii

`@theme inline` derives the ladder from the theme's `--radius` (10px by
default), so a theme that asks for square corners gets them everywhere.

| Token             | Default | Use                                          |
| ----------------- | ------- | -------------------------------------------- |
| `rounded-sm`      | 6px     | rows, chips, badges, keycaps, menu items     |
| `rounded-control` | 7px     | buttons, toggles, segmented choices, tabs    |
| `rounded-md`      | 8px     | text fields, selects, small cards            |
| `rounded-lg`      | 10px    | menus, popovers, hover cards, the composer   |
| `rounded-xl`      | 14px    | dialogs, the command palette                 |

1. **A child's radius is never larger than its parent's.**
2. **Bare `rounded` is not a token** — it compiles to a hard 4px. Use
   `rounded-sm`.

Sanctioned exceptions: `rounded-[inherit]`, `rounded-none`, `rounded-full`
on true circles (avatars, switch tracks), the chat-bubble tail radii and the
composer seam. Clamp instead of hardcoding where an optical cap is needed:
`rounded-[min(var(--radius-md),10px)]`.

## Surfaces

- **Panel** (`bg-background`) holds content. **Window and sidebar**
  (`bg-sidebar`) recede behind it, a step darker in dark themes and a warm
  grey around a white panel in light ones.
- **Floating panels** (menus, popovers, hover cards, tooltips, dialogs,
  sheets) use one recipe: `bg-popover`, the theme radius, and `shadow-float`
  — a 1px ring in the stronger line plus one soft cast shadow. No `border`.
  `.cm-menu-surface` carries the same recipe for hand-built menus.
- **Soft blocks** (the person's message, a code block, a quoted reply) are
  `bg-soft` with no border.
- **Inputs** are the one boxed thing on a panel: `border-line-strong` on
  `bg-popover`, `rounded-md`.
- No inner separator lines in cards, dialog footers or menus. A dialog
  footer is a row of buttons at the bottom right, not a ruled band.
  `Separator` exists for the rare rule that is genuinely needed and draws a
  quiet hairline.

## Status vocabulary

`StatusIndicator` in `src/components/ui/status-indicator.tsx` renders it.
Pass `showLabel` for "symbol + word" (the default everywhere there is room);
without it the symbol is named for assistive tech and, unless
`withTooltip={false}`, explains itself on hover. It accepts the vocabulary
(`needs-you`, `working`, `monitoring`, `done`, `idle`, `failed`) or a pane
status (`permission` → Needs you, `review` → Done). `label` swaps the word
for a more specific phrase and keeps the symbol and tone. `StatusSymbol` is
the glyph alone, for inline use.

| Word       | Symbol                     | Ink                      | Weight |
| ---------- | -------------------------- | ------------------------ | ------ |
| Needs you  | circle with exclamation    | `text-needs-you`         | 600    |
| Working    | arc that turns             | `text-foreground`        | 500    |
| Monitoring | eye                        | `text-muted-foreground`  | 500    |
| Done       | check                      | `text-ok`                | 500    |
| Idle       | pause bars                 | `text-subtle-foreground` | 500    |
| Failed     | cross                      | `text-bad`               | 500    |

Never a bare dot, and never colour alone. A dim row keeps its live status
word at full strength.

## Shared pieces

All in `src/components/ui/`:

- `ProjectTag` — two mono initials on a soft tint of the project colour
  (neutral without one); names the project for assistive tech.
- `ProviderLogoStack` — the official provider logos, overlapping slightly
  when there is more than one, current on top. White-only marks flip on light
  themes. Set `--logo-stack-surface` when it sits on something other than the
  panel (the sidebar sets it for you).
- `Meter` — a 4px track (`bg-line-strong`) with a secondary-ink fill and an
  optional percentage; `role="meter"`. For quantities, never for status.
- `StatusIndicator` / `StatusSymbol` — above.

## Buttons

`Button` in `src/components/ui/button.tsx`. Flat: no bevels, no cast shadows.

| Variant       | Look                                                         |
| ------------- | ------------------------------------------------------------ |
| `default`     | the primary action: ink-filled (`bg-foreground text-background`), weight 600 |
| `inverse`     | the same ink fill, kept for decisions inside the conversation |
| `secondary`   | a quiet text button in secondary ink, soft fill on hover     |
| `ghost`       | icon and toolbar buttons, soft fill on hover                 |
| `outline`     | a secondary action that must read as a button: 1px ring, no fill |
| `toolbar`     | the outline look in secondary ink                            |
| `destructive` | `text-bad`, `bg-bad-soft` on hover                           |
| `link`        | underlined text                                              |

Disabled is a state, not an opacity: the primary fill becomes the stronger
line with quiet ink, the others take quiet ink.

| Size            | Height | Use                                 |
| --------------- | ------ | ----------------------------------- |
| `xs`            | 24px   | inline, inside dense text rows      |
| `sm`            | 28px   | toolbars, panel headers, page actions |
| default         | 32px   | dialogs and forms (fields and selects share it) |
| `lg`            | 36px   | the one primary action on a first-run screen |

A call site never patches a button's height, padding or corner from the
outside; the contract test fails if it does.

`Tabs` and `ToggleGroup` / `Toggle` are the segmented choice: plain labels,
the selected one takes `bg-sel` and weight 600. `Switch` is a 30×18 pill:
the stronger line off, ink on with a background-coloured knob. `Checkbox` is
ink-filled when checked.

## Menus

`DropdownMenu`, `ContextMenu`, `Select`, `Command` and the constants in
`menu-chrome.tsx` share one recipe: the floating panel surface with 6px of
inner padding; 30px rows (`text-body-sm`) with a 14px icon in secondary ink;
group labels in quiet sentence case (`text-caption font-medium
text-subtle-foreground`); the active row a soft `bg-sel` fill; destructive
rows in `text-bad` on `bg-bad-soft`; shortcut keys as quiet mono on the
right (`MenuKeycap`, `DropdownMenuShortcut`). Rules inside a menu are rare;
prefer a group label.

## Keys

`Kbd` is quiet mono at `text-caption` in `text-subtle-foreground`, no chip.
`KbdKeys` draws a combo as one key per element joined by a quiet `+`, so it
reads and copies as `Ctrl+Shift+P`. `KeyHint` pairs a key with what it does
in overlay footers.

## Icons

Three sizes — `size-3`, `size-3.5`, `size-4` — one spelling (`size-*`, never
`h-4 w-4`), and one stroke weight (1.75, from a base-layer rule on lucide
icons). Rows and menus use `size-3.5`. True circles and brand logos are
carved out.

## Motion

Three durations, always explicit:

- `duration-100` — controls (hover, press)
- `duration-150` — surfaces (panels, rows, cards)
- `duration-250` — overlays (dialogs, popovers, sheets)

An implicit duration silently inherits 150ms. Name the properties that
transition rather than using `transition-all`, and gate anything that loops
on `motion-safe:`.

Dialogs enter at `duration-250` and leave at `data-closed:duration-150`.
Centered dialogs zoom; dialogs anchored near the top (the command palette,
the search overlays) drop in from above with `DIALOG_TOP_ANCHORED_MOTION`. An
overlay rendered behind a store flag stays mounted after its first open
(`useMountedOnceOpen`).

Reduced motion is global. One block in `src/globals.css` collapses every
animation and transition to its end state when the OS asks for it, or when
Settings → Appearance → Reduce motion puts the `reduce-motion` class on
`<html>`. A JS-driven animation reads `useReducedMotionConfig()` from
`motion/react` or checks the class. Spinners (`Spinner`) and the Working
status symbol (`cm-status-spin`) breathe instead of freezing, because a
frozen spinner reads as a hung app. A refresh icon that spins in place keeps
its icon and puts `aria-busy` on its button.

Nothing else loops. Needs you does not ping or pulse: its symbol, its word
and the one hot colour carry it.

## Focus

One base-layer `:focus-visible` rule in `src/globals.css` gives every
focusable element the same outline. Do not suppress it with `outline-none`
unless focus is genuinely shown some other way — a dialog that takes focus as
a whole, a command list whose selected row is filled, a bare input inside a
container that carries `focus-within:`.

When the ring has to hug a different shape, one recipe layers on top:

```
focus-visible:ring-2 focus-visible:ring-ring/60
```

## Scrollbars

- `thin-scrollbar` — a thin, quiet bar for a list that is tall enough to keep
  one.
- `no-scrollbar` — hides the bar, for a tab strip or rail that scrolls by drag
  and wheel.

Do not hand-roll `[scrollbar-width:…]` plus a `::-webkit-scrollbar` block:
the two render differently on WebKitGTK, which is the engine this app ships
on.

## Numbers

Anything that ticks — timers, counts, sizes, percentages — carries
`tabular-nums`, so a `0s → 1m` change does not nudge its neighbours sideways.

## The guardrail

`src/lib/ui-token-contract.test.ts` and `src/lib/ui-token-drift.test.ts`
count violations per category and fail if any count rises.
`src/lib/theme-color-contract.test.ts` keeps raw palette utilities and faded
text out and checks every built-in theme's quiet ink on every surface;
`src/lib/themes.test.ts` checks that the solved selected fills read on the
panel, the raised surface and the sidebar.

Tailwind v4 only generates CSS for classes it can see in the source, and jsdom
never loads that CSS — so a migration can pass every test and still ship an
unstyled surface. After a token migration, build and check the compiled CSS
contains the new utilities:

```
npm run build
grep -o 'bg-sel\|text-needs-you\|shadow-float' dist/assets/*.css | sort -u
```
