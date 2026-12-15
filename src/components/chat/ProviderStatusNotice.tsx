import { useState } from "react";
import { RotateCw, TriangleAlert, X } from "lucide-react";
import { Spinner } from "@/components/ui/spinner";

import { signInToProvider } from "@/lib/agent-chat/provider-sign-in";

import {
  selectVisibleHealthReport,
  useProviderHealth,
  useProviderHealthRecoveryPoll,
} from "@/stores/provider-health-store";
import type { AgentChatProviderKind } from "@/tauri/types";
import { cn } from "@/lib/utils";

const PROVIDER_LABEL: Record<AgentChatProviderKind, string> = {
  claude: "Claude",
  codex: "Codex",
  cursor: "Cursor",
  grok: "Grok",
  antigravity: "Antigravity",
  hermes: "Hermes",
  acp: "Custom agent",
  opencode: "OpenCode",
};

const ACTION_CLASS =
  "shrink-0 rounded-sm px-1.5 py-0.5 text-label font-medium text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground disabled:text-subtle-foreground focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus-ring";

export function ProviderStatusNotice({
  provider,
  workspaceId = null,
}: {
  provider: AgentChatProviderKind;
  workspaceId?: string | null;
}) {
  useProviderHealthRecoveryPoll(provider);
  const report = useProviderHealth((s) =>
    selectVisibleHealthReport(s, provider),
  );
  const dismiss = useProviderHealth((s) => s.dismiss);
  const refresh = useProviderHealth((s) => s.refresh);
  const checking = useProviderHealth((s) => !!s.slots[provider].inFlight);
  const [signingIn, setSigningIn] = useState(false);
  if (!report || provider === "hermes") return null;
  const label = PROVIDER_LABEL[report.provider];
  const isError = report.status === "error";
  const loginCommand = report.login_command;
  return (
    // Floating overlay pinned near the pane top (below the floating
    // titlebar band in GUI chrome) so surfacing/dismissing the banner
    // never shifts the transcript. Host surfaces provide `relative`.
    <div className="pointer-events-none absolute inset-x-0 top-11 z-20 flex justify-center px-4">
      <div
        role="alert"
        data-testid="provider-status-notice"
        className={cn(
          "pointer-events-auto max-w-110 rounded-lg bg-popover text-body-sm text-foreground shadow-float",
        )}
      >
        <div className="flex items-center gap-2.5 py-1.5 pl-3 pr-1.5">
          <TriangleAlert
            className={cn("size-3.5 shrink-0", isError ? "text-bad" : "text-muted-foreground")}
            aria-label={isError ? "Error" : "Warning"}
          />
          <div
            className="min-w-0 select-text line-clamp-2"
            title={report.message ?? undefined}
          >
            <span className="font-medium">{label}</span>
            <span className="mx-1.5 text-subtle-foreground">·</span>
            <span className="text-muted-foreground">
              {report.message ?? `${label} is unavailable.`}
            </span>
          </div>
          {loginCommand && (
            <button
              type="button"
              disabled={signingIn}
              onClick={() => {
                setSigningIn(true);
                void signInToProvider(provider, loginCommand, workspaceId).finally(
                  () => setSigningIn(false),
                );
              }}
              className={ACTION_CLASS}
            >
              Sign in
            </button>
          )}
          <button
            type="button"
            aria-label={`Re-check ${label}`}
            title="Re-check"
            disabled={checking}
            onClick={() => void refresh(provider, { force: true })}
            className={cn(ACTION_CLASS, "p-0.5")}
          >
            {checking ? (
              <Spinner className="size-3.5" aria-hidden />
            ) : (
              <RotateCw className="size-3.5" aria-hidden />
            )}
          </button>
          <button
            type="button"
            aria-label={`Dismiss ${label} provider status`}
            onClick={() => dismiss(provider)}
            className={cn(ACTION_CLASS, "p-0.5")}
          >
            <X className="size-3.5" aria-hidden />
          </button>
        </div>
      </div>
    </div>
  );
}
