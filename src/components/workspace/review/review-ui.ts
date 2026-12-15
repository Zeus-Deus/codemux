export const tzEyebrow = "text-label";
export const tzMeta = "text-body-sm";
export const tzMetaNum = "text-body-sm";
export const tzBody = "text-body";
export const tzBodyLg = "text-body";
export const tzRowTitle = "text-body";
export const tzPanelHeader = "text-body-lg";
export const tzPanelTitle = "text-lead";
export const tzLog = "text-body-sm";

export const underRowInset = "ml-3 mr-3 @md:ml-[72px]";

const BASE =
  "inline-flex h-8 shrink-0 items-center justify-center gap-1.5 rounded-control border-0 " +
  "px-3 text-body-sm font-medium transition-colors duration-100 outline-none " +
  "focus-visible:ring-2 focus-visible:ring-ring/60 disabled:pointer-events-none";

const RING = "shadow-[inset_0_0_0_1px_var(--color-line-strong)]";
const INK = "bg-foreground font-semibold text-background hover:bg-foreground/90";

export const btnCard = `${BASE} ${RING} bg-transparent text-foreground hover:bg-sel`;

export const btnCardStrong = `${BASE} ${RING} bg-transparent font-semibold text-foreground hover:bg-sel`;

export const btnEmber = `${BASE} ${INK}`;

export const btnEmberSolid = `${BASE} ${INK}`;

export const btnGreenTint = `${BASE} ${RING} bg-transparent font-semibold text-ok hover:bg-ok-soft`;

export const btnGreenSolid = `${BASE} ${INK}`;

export const btnGreenMuted = `${BASE} ${RING} bg-transparent text-foreground hover:bg-sel`;

export const btnQuiet = `${BASE} bg-transparent text-muted-foreground hover:bg-sel hover:text-foreground`;

export const spinnerRing =
  "size-2.5 shrink-0 rounded-full border-[1.6px] border-current border-r-transparent motion-safe:animate-spin";

const BASE_XS =
  "inline-flex h-6 shrink-0 items-center justify-center gap-1 rounded-sm border-0 " +
  "px-2 text-body-sm font-medium transition-colors duration-100 outline-none " +
  "focus-visible:ring-2 focus-visible:ring-ring/60";

export const btnEmberXs = `${BASE_XS} bg-transparent font-semibold text-foreground hover:bg-sel`;

export const btnCardXs = `${BASE_XS} bg-transparent text-muted-foreground hover:bg-sel hover:text-foreground`;

export function relativeAge(iso: string | null | undefined): string | null {
  if (!iso) return null;
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return null;
  const seconds = Math.max(0, Math.round((Date.now() - then) / 1000));
  if (seconds < 45) return "just now";
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${Math.max(1, minutes)}m ago`;
  const hours = Math.round(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.round(hours / 24);
  if (days < 30) return `${days}d ago`;
  return new Date(then).toLocaleDateString();
}

export function shortAge(ms: number): string {
  const seconds = Math.max(0, Math.round(ms / 1000));
  if (seconds < 60) return `${seconds}s`;
  const minutes = Math.round(seconds / 60);
  if (minutes < 60) return `${minutes}m`;
  return `${Math.round(minutes / 60)}h`;
}

export function groupDigits(n: number): string {
  return n.toLocaleString("en-US");
}

export type CheckState = "pass" | "fail" | "running" | "neutral";

export function checkState(conclusion: string | null, status: string): CheckState {
  const s = (conclusion ?? status).toLowerCase();
  if (s === "pass" || s === "success" || s === "neutral") return "pass";
  if (s === "fail" || s === "failure" || s === "error" || s === "timed_out") return "fail";
  if (s === "skipping" || s === "skipped" || s === "cancel" || s === "cancelled")
    return "neutral";
  return "running";
}

export function plural(n: number, one: string, many = `${one}s`): string {
  return `${n} ${n === 1 ? one : many}`;
}

export function reviewBodyRequirement(verdict: string, body: string): string | null {
  if (body.trim() !== "" || verdict === "approve") return null;
  return verdict === "request-changes"
    ? "Requesting changes needs a message saying what has to change."
    : "A comment review needs a message.";
}
