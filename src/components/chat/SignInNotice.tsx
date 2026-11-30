import { useState } from "react";
import { X } from "lucide-react";

import { signInToProvider } from "@/lib/agent-chat/provider-sign-in";
import { useProviderHealth } from "@/stores/provider-health-store";
import type { AgentChatProviderKind } from "@/tauri/types";

const ACTION_CLASS =
  "shrink-0 rounded-sm px-1.5 py-0.5 text-label font-medium text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground disabled:text-subtle-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring";

/**
 * Transcript row for a run that failed because the provider's CLI is
 * signed out. Same line as a session error, plus the two actions that
 * fix it. The actions always show: the failed run is fresher evidence than
 * the cached health report, which is often a `ready` probed when the pane
 * mounted, before the CLI was signed out or its token was revoked.
 */
export function SignInNotice({
  provider,
  message,
  workspaceId,
}: {
  provider: AgentChatProviderKind;
  message: string;
  workspaceId: string | null;
}) {
  const report = useProviderHealth((s) => s.slots[provider].report);
  const refresh = useProviderHealth((s) => s.refresh);
  const checking = useProviderHealth((s) => !!s.slots[provider].inFlight);
  const [signingIn, setSigningIn] = useState(false);
  return (
    <div
      data-testid="sign-in-notice"
      className="flex flex-wrap items-center gap-x-2.5 gap-y-1 text-body-sm text-foreground"
    >
      <X className="size-3.5 shrink-0 text-bad" aria-label="Error" />
      <span className="min-w-0 flex-1 select-text">{message}</span>
      <button
        type="button"
        disabled={signingIn}
        onClick={() => {
          setSigningIn(true);
          void signInToProvider(
            provider,
            report?.login_command,
            workspaceId,
          ).finally(() => setSigningIn(false));
        }}
        className={ACTION_CLASS}
      >
        Sign in
      </button>
      <button
        type="button"
        disabled={checking}
        onClick={() => void refresh(provider, { force: true })}
        className={ACTION_CLASS}
      >
        {checking ? "Checking…" : "Re-check"}
      </button>
    </div>
  );
}
