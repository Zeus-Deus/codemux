/**
 * Shared look for the composer's command surfaces: the `+` menu
 * ({@link ComposerCommandMenu}) and the typed `/` and `@` popup
 * ({@link SlashCommandPopup}). Both are floating panels over the composer:
 * the raised surface, the theme radius and one soft shadow.
 */

/** The floating-panel recipe. */
export const COMMAND_MENU_SURFACE =
  "rounded-lg bg-popover text-popover-foreground shadow-float";

/** Quiet sentence-case group labels for cmdk groups. */
export const COMMAND_MENU_GROUP_HEADING = [
  "**:[[cmdk-group-heading]]:px-2",
  "**:[[cmdk-group-heading]]:pt-2 **:[[cmdk-group-heading]]:pb-1",
  "**:[[cmdk-group-heading]]:text-caption",
  "**:[[cmdk-group-heading]]:font-medium",
  "**:[[cmdk-group-heading]]:text-subtle-foreground",
].join(" ");

/** Row chrome: a 30px row whose highlighted state is the soft selected
 *  fill. Pair with `group/row` children via {@link COMMAND_MENU_ICON}. */
export const COMMAND_MENU_ROW = [
  "group/row relative flex items-center gap-2.5 rounded-sm px-2 text-body-sm",
  "cursor-pointer outline-none select-none",
  "data-[selected=true]:bg-sel",
].join(" ");

/** Default icon colour: secondary ink, full ink on the highlighted row. */
export const COMMAND_MENU_ICON =
  "text-muted-foreground group-data-[selected=true]/row:text-foreground";

/** Words kept in capitals when a group key is put in sentence case. */
const ACRONYMS: Record<string, string> = { mcp: "MCP", github: "GitHub" };

/**
 * A group key ("MCP SERVERS", "MESSAGE DELIVERY") as its sentence-case
 * label ("MCP servers", "Message delivery"). The keys stay upper case:
 * they identify groups in code and tests.
 */
export function commandGroupLabel(group: string): string {
  return group
    .toLowerCase()
    .split(" ")
    .map((word, index) => {
      if (ACRONYMS[word]) return ACRONYMS[word];
      return index === 0 ? word.charAt(0).toUpperCase() + word.slice(1) : word;
    })
    .join(" ");
}
