import { vi } from "vitest";
import { MOBILE_LAYOUT_QUERY } from "@/hooks/use-mobile-layout";

/** Match only the app layout query, leaving motion, theme and input preferences alone. */
export function mockMobileLayout() {
  vi.stubGlobal("matchMedia", (query: string) => ({
    matches: query === MOBILE_LAYOUT_QUERY,
    addEventListener: vi.fn(),
    removeEventListener: vi.fn(),
  }));
}
