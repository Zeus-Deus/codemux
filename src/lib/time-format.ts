import { getTimeFormat, type TimeFormat } from "@/stores/settings-store";

export function withTimeFormat(
  options: Intl.DateTimeFormatOptions = {},
  format: TimeFormat = getTimeFormat(),
): Intl.DateTimeFormatOptions {
  if (format === "system") return options;
  const { hour12: _hour12, hourCycle: _hourCycle, ...rest } = options;
  return format === "12h"
    ? { ...rest, hour12: true }
    : { ...rest, hourCycle: "h23" };
}
