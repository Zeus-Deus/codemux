import { isRemoteClient } from "@/components/remote/is-remote-client";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { useFeatureFlags } from "@/stores/feature-flags";
import { useUIStore } from "@/stores/ui-store";
import { useAppStore } from "@/stores/app-store";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { CHAT_COLUMN } from "./chat-column";

const INLINE_LINK =
  "h-6 rounded-sm font-medium text-foreground underline decoration-line-strong underline-offset-3 transition-[text-decoration-color] duration-100 hover:decoration-foreground";
const QUIET_LINK =
  "h-6 rounded-sm text-muted-foreground transition-colors duration-100 hover:text-foreground";

/** Importing reads chat history from this computer, so it needs agent chat,
 *  the desktop app itself (not a web remote client) and the desktop layout. */
export function useCanImportLocalSessions(): boolean {
  const enabled = useFeatureFlags((s) => s.enableAgentChat);
  const mobile = useMobileLayout();
  return enabled && !isRemoteClient() && !mobile;
}

export function LocalSessionImportEntry({ firstRun = false }: { firstRun?: boolean }) {
  const canImport = useCanImportLocalSessions();
  const empty = useAppStore((s) => s.appState !== null && (s.appState.workspaces?.length ?? 0) === 0);
  const dismissed = useUIStore((s) => s.localSessionImportOfferDismissed);
  const dismiss = useUIStore((s) => s.dismissLocalSessionImportOffer);
  const setOpen = useUIStore((s) => s.setShowLocalSessionImport);
  if (!canImport || (firstRun && (!empty || dismissed))) return null;
  // First run: one quiet line under the project actions, which are the
  // primary way in. Import is an aside for people arriving with history.
  if (firstRun) {
    return <p className={cn(CHAT_COLUMN, "flex flex-wrap items-center gap-x-2 gap-y-0.5 text-label text-subtle-foreground")}>
      <span>Already working with Claude Code or Codex?</span>
      <button type="button" className={INLINE_LINK} onClick={() => setOpen(true)}>Import recent chats</button>
      <span aria-hidden>·</span>
      <button type="button" className={QUIET_LINK} onClick={dismiss}>Not now</button>
    </p>;
  }
  return <div className="space-y-2 text-body text-muted-foreground">
    <p>Copy recent Claude Code and Codex chats from this computer into read-only conversations.</p>
    <div className="flex items-center gap-2">
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>Import recent chats</Button>
    </div>
  </div>;
}
