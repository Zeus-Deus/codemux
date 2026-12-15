import { useEffect, useState } from "react";
import { create } from "zustand";
import { TYPOGRAPHY_DEFAULTS, TYPOGRAPHY_RANGES } from "@/lib/typography";
import { cn } from "@/lib/utils";

const HOLD_MS = 900;

interface InterfaceSizeAnnouncement {
  size: number;
  atLimit: "min" | "max" | null;
  seq: number;
}

const useInterfaceSizeHudStore = create<{ announcement: InterfaceSizeAnnouncement | null }>(
  () => ({ announcement: null }),
);

export function announceInterfaceSize(size: number, step: "in" | "out" | "reset", changed: boolean): void {
  const { min, max } = TYPOGRAPHY_RANGES.interface;
  const atLimit =
    changed || step === "reset"
      ? null
      : step === "in" && size >= max
        ? "max"
        : step === "out" && size <= min
          ? "min"
          : null;
  useInterfaceSizeHudStore.setState((state) => ({
    announcement: { size, atLimit, seq: (state.announcement?.seq ?? 0) + 1 },
  }));
}

export function interfaceSizeLabel(announcement: Pick<InterfaceSizeAnnouncement, "size" | "atLimit">): string {
  const { size, atLimit } = announcement;
  if (atLimit === "max") return `Maximum size · ${size}px`;
  if (atLimit === "min") return `Minimum size · ${size}px`;
  return size === TYPOGRAPHY_DEFAULTS.interfaceSize ? `Interface ${size}px · default` : `Interface ${size}px`;
}

export function InterfaceSizeHud() {
  const announcement = useInterfaceSizeHudStore((s) => s.announcement);
  const [visible, setVisible] = useState(false);

  useEffect(() => {
    if (!announcement) return;
    setVisible(true);
    const timer = window.setTimeout(() => setVisible(false), HOLD_MS);
    return () => window.clearTimeout(timer);
  }, [announcement]);

  if (!announcement) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      data-testid="interface-size-hud"
      data-visible={visible}
      className={cn(
        "pointer-events-none fixed top-14 left-1/2 z-[60] flex h-8 min-w-[140px] -translate-x-1/2 items-center justify-center rounded-lg bg-popover px-3 text-body-sm font-medium text-popover-foreground tabular-nums shadow-float transition-opacity duration-150 motion-reduce:transition-none",
        visible ? "opacity-100" : "opacity-0",
      )}
    >
      {interfaceSizeLabel(announcement)}
    </div>
  );
}
