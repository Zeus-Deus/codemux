import React from "react";
import { useMobileViewport } from "@/hooks/use-mobile-layout";
import ReactDOM from "react-dom/client";

export function dismissSplash(): void {
  const splash = document.getElementById("splash");
  if (!splash) return;
  splash.classList.add("fade-out");
  splash.addEventListener("transitionend", () => splash.remove(), { once: true });
}

const BOOT_BG = "var(--background, var(--cm-boot-bg))";
const BOOT_FG = "var(--foreground, var(--cm-boot-fg))";
const BOOT_SURFACE = "var(--card, var(--cm-boot-bg))";
const BOOT_MUTED_FG =
  "var(--muted-foreground, color-mix(in srgb, var(--cm-boot-fg) 62%, transparent))";
const BOOT_HAIRLINE =
  "var(--border, color-mix(in srgb, var(--cm-boot-fg) 14%, transparent))";
const BOOT_FIELD_BORDER =
  "var(--input, color-mix(in srgb, var(--cm-boot-fg) 20%, transparent))";

export const bootstrapColors = {
  background: BOOT_BG,
  foreground: BOOT_FG,
  surface: BOOT_SURFACE,
  mutedForeground: BOOT_MUTED_FG,
  hairline: BOOT_HAIRLINE,
  fieldBorder: BOOT_FIELD_BORDER,
} as const;

export const overlayStyle: React.CSSProperties = {
  position: "fixed",
  inset: 0,
  zIndex: 2147483645,
  display: "flex",
  alignItems: "safe center",
  height: "var(--mobile-height, 100dvh)",
  top: "var(--mobile-top, 0px)",
  justifyContent: "center",
  overflowY: "auto",
  padding:
    "max(var(--connect-gutter, 24px), var(--mobile-safe-top, env(safe-area-inset-top))) " +
    "max(var(--connect-gutter, 24px), var(--mobile-safe-right, env(safe-area-inset-right))) " +
    "max(var(--connect-gutter, 24px), var(--mobile-safe-bottom, env(safe-area-inset-bottom))) " +
    "max(var(--connect-gutter, 24px), var(--mobile-safe-left, env(safe-area-inset-left)))",
  overflowWrap: "anywhere",
  background: BOOT_BG,
  color: BOOT_FG,
  fontFamily: "var(--font-sans, system-ui, -apple-system, sans-serif)",
};

export const cardStyle: React.CSSProperties = {
  width: "100%",
  maxWidth: 380,
  background: BOOT_SURFACE,
  border: `1px solid ${BOOT_HAIRLINE}`,
  borderRadius: 14,
  minWidth: 0,
  padding: "var(--connect-card-padding, 28px)",
  boxShadow: "0 10px 30px rgba(0,0,0,0.18)",
};

export const inputStyle: React.CSSProperties = {
  width: "100%",
  boxSizing: "border-box",
  padding: "10px 12px",
  fontSize: 13,
  color: BOOT_FG,
  background: BOOT_BG,
  border: `1px solid ${BOOT_FIELD_BORDER}`,
  borderRadius: 9,
  outline: "none",
};

export const primaryButtonStyle = (busy: boolean): React.CSSProperties => ({
  marginTop: 18,
  width: "100%",
  padding: "10px 14px",
  fontSize: 13.5,
  fontWeight: 600,
  cursor: busy ? "default" : "pointer",
  color: "oklch(0.205 0.006 40)",
  background: "var(--accent-ember, oklch(0.705 0.152 47))",
  border: "none",
  borderRadius: 9,
  opacity: busy ? 0.7 : 1,
});

export const errorStyle: React.CSSProperties = {
  marginTop: 12,
  fontSize: 12.5,
  lineHeight: 1.45,
  color: "var(--status-attention, oklch(0.685 0.17 22))",
};

export const switchLinkStyle: React.CSSProperties = {
  marginTop: 16,
  width: "100%",
  fontSize: 12,
  fontWeight: 500,
  cursor: "pointer",
  color: BOOT_MUTED_FG,
  background: "transparent",
  border: "none",
  textAlign: "center",
  textDecoration: "underline",
  textUnderlineOffset: 2,
};

function BootstrapViewport({ children }: { children: React.ReactNode }) {
  useMobileViewport();
  return <>{children}</>;
}

export class BootstrapOverlay {
  private container: HTMLDivElement | null = null;
  private root: ReactDOM.Root | null = null;

  private ensure(): ReactDOM.Root {
    if (this.root) return this.root;
    dismissSplash();
    const el = document.createElement("div");
    el.id = "codemux-remote-bootstrap";
    document.body.appendChild(el);
    this.container = el;
    this.root = ReactDOM.createRoot(el);
    return this.root;
  }

  render(node: React.ReactElement): void {
    this.ensure().render(<React.StrictMode><BootstrapViewport>{node}</BootstrapViewport></React.StrictMode>);
  }

  remove(): void {
    this.root?.unmount();
    this.container?.remove();
    this.root = null;
    this.container = null;
  }
}
