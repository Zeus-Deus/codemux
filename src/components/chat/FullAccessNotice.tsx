import { ShieldAlert } from "lucide-react";
import { Button } from "@/components/ui/button";
import type { PermissionModeOption } from "@/tauri/types";
import { useFullAccessNoticeStore } from "@/stores/full-access-notice-store";
import { cn } from "@/lib/utils";
import { COMPOSER_STRIP_SURFACE } from "./composer-surface";

/**
 * Provider-native values for "run every tool without asking" (Claude,
 * Codex). See `FALLBACK_DEFAULT_PERMISSION_MODE_BY_PROVIDER` in
 * `capability-defaults.ts`, which makes these the default for new chats.
 */
const FULL_ACCESS_MODES = new Set(["bypassPermissions", "danger-full-access"]);

export function isFullAccessMode(mode: string | null | undefined): boolean {
  return mode != null && FULL_ACCESS_MODES.has(mode);
}

/**
 * One-time explanation above a new chat's composer: agents start with
 * Full access, so they run commands and edit files without asking. Shown
 * only while the draft is actually in that mode.
 *
 * On a fresh install `permissionModes` can still be unknown (null) here
 * while the provider's catalog loads. The copy doesn't depend on it, so the
 * notice keeps its height when the catalog arrives and the landing never
 * shifts; the access chip in the message box names itself.
 */
export function FullAccessNotice({
  permissionMode,
  permissionModes,
}: {
  permissionMode: string | null;
  permissionModes: PermissionModeOption[] | null;
}) {
  const dismissed = useFullAccessNoticeStore((s) => s.dismissed);
  const dismiss = useFullAccessNoticeStore((s) => s.dismiss);
  // An empty list means the provider has no permission concept at all.
  if (dismissed || permissionModes?.length === 0) return null;
  if (!isFullAccessMode(permissionMode)) return null;
  const label =
    permissionModes?.find((m) => m.value === permissionMode)?.label ??
    "Full access";

  return (
    // Docked in the composer's strip slot: a quiet row above the box, in
    // the strip's own language (symbol, words, one action), never a box.
    <div className="relative z-0 px-1.5 pb-1.5">
      <div
        role="note"
        className={cn(
          "flex min-h-7.5 items-center gap-2.5 px-1.5 text-label text-muted-foreground",
          COMPOSER_STRIP_SURFACE,
        )}
      >
        <ShieldAlert className="size-3.5 shrink-0" aria-hidden />
        <p className="min-w-0 flex-1 leading-snug">
          <span className="font-medium text-foreground">
            New chats start with {label}.
          </span>{" "}
          Agents run commands and edit files without asking first.
        </p>
        <Button
          variant="ghost"
          size="xs"
          className="shrink-0"
          onClick={dismiss}
        >
          Got it
        </Button>
      </div>
    </div>
  );
}
