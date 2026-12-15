import type { CSSProperties } from "react";
import { cn } from "@/lib/utils";

const ACCENT = "var(--cm-theme-brand-accent, var(--primary))";
const INK = `linear-gradient(to bottom, color-mix(in oklab, ${ACCENT} 55%, var(--foreground)) 30%, color-mix(in oklab, ${ACCENT} 18%, var(--foreground)) 95%)`;
const GRAIN =
  "url(\"data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='200' height='200'%3E%3Cfilter id='n'%3E%3CfeTurbulence type='fractalNoise' baseFrequency='.85' numOctaves='3' stitchTiles='stitch'/%3E%3CfeColorMatrix values='0 0 0 0 1 0 0 0 0 1 0 0 0 0 1 0 0 0 .5 0'/%3E%3C/filter%3E%3Crect width='100%25' height='100%25' filter='url(%23n)'/%3E%3C/svg%3E\")";

export interface EngravedPlateProps {
  src: string;
  position?: string;
  /** CSS mask size for the plate. The default fits the window's height:
   *  up to 16:9 that matches `cover`, and on ultrawide windows the plate
   *  keeps its corner instead of swelling across the middle. */
  size?: string;
  washAt?: string;
  fade?: string;
  caption?: string;
  className?: string;
}

export function EngravedPlate({
  src,
  position = "right bottom",
  size = "auto 100%",
  washAt = "78% 70%",
  fade,
  caption,
  className,
}: EngravedPlateProps) {
  const mask = fade ? `url(${src}), ${fade}` : `url(${src})`;
  const plate: CSSProperties = {
    background: INK,
    opacity: "var(--cm-bd-ink)",
    maskImage: mask,
    WebkitMaskImage: mask,
    maskSize: fade ? `${size}, 100% 100%` : size,
    WebkitMaskSize: fade ? `${size}, 100% 100%` : size,
    maskPosition: fade ? `${position}, center` : position,
    WebkitMaskPosition: fade ? `${position}, center` : position,
    maskRepeat: "no-repeat",
    WebkitMaskRepeat: "no-repeat",
    maskComposite: "intersect",
    WebkitMaskComposite: "source-in",
  };
  return (
    <div aria-hidden className={cn("pointer-events-none overflow-hidden bg-background", className)}>
      <div
        className="absolute inset-0"
        style={{
          background: `radial-gradient(55% 75% at ${washAt}, color-mix(in oklab, ${ACCENT} var(--cm-bd-wash), transparent), transparent 70%)`,
        }}
      />
      <div className="absolute inset-0" style={plate} />
      <div className="absolute inset-0 opacity-[0.06] mix-blend-overlay" style={{ backgroundImage: GRAIN }} />
      {caption && (
        <div className="absolute right-5 bottom-3 font-mono text-[10px] uppercase tracking-[0.14em] text-subtle-foreground">
          {caption}
        </div>
      )}
    </div>
  );
}
