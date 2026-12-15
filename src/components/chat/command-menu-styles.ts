export const COMMAND_MENU_SURFACE =
  "rounded-lg bg-popover text-popover-foreground shadow-float";

export const COMMAND_MENU_GROUP_HEADING = [
  "**:[[cmdk-group-heading]]:px-2",
  "**:[[cmdk-group-heading]]:pt-2 **:[[cmdk-group-heading]]:pb-1",
  "**:[[cmdk-group-heading]]:text-caption",
  "**:[[cmdk-group-heading]]:font-medium",
  "**:[[cmdk-group-heading]]:text-subtle-foreground",
].join(" ");

export const COMMAND_MENU_ROW = [
  "group/row relative flex items-center gap-2.5 rounded-sm px-2 text-body-sm",
  "cursor-pointer outline-none select-none",
  "data-[selected=true]:bg-sel",
].join(" ");

export const COMMAND_MENU_ICON =
  "text-muted-foreground group-data-[selected=true]/row:text-foreground";

const ACRONYMS: Record<string, string> = { mcp: "MCP", github: "GitHub" };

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
