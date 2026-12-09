import "@fontsource/instrument-serif/latin-400-italic.css";
import { useState, type ReactNode } from "react";
import { Grid2x2Plus } from "lucide-react";
import { ChatGptConnectionErrors } from "@/components/auth/chatgpt-connection";
import { Button } from "@/components/ui/button";
import { installProvider, signInToProvider } from "@/lib/agent-chat/provider-sign-in";
import { useChatGptStore } from "@/stores/chatgpt-store";
import { newChatReadiness } from "@/lib/agent-chat/new-chat-defaults";
import { defaultAccountSignedIn, useProviderAccounts } from "@/stores/provider-accounts-store";
import { useUIStore } from "@/stores/ui-store";
import type { AgentChatProviderKind, ProviderHealthReport } from "@/tauri/types";
import { AGENT_NAME, dismissConnectAgent, type FirstRunAgents } from "./first-run-agents";
import { ProviderLogo } from "./provider-logo";
import { cn } from "@/lib/utils";
import { CHAT_COLUMN } from "./chat-column";

/** The agents a fresh machine is offered, each with a one-click way in.
 *  The rest live behind "More agents". */
const CARD_PROVIDERS: readonly AgentChatProviderKind[] = ["claude", "codex", "opencode"];

const openProvidersSettings = () => useUIStore.getState().setShowSettings(true, "providers");

/**
 * First-run landing when no agent on this machine can run yet: one row per
 * agent with the step that fixes it (sign in, or install), plus the way to
 * the rest of them. The landing re-checks as the user comes back, and
 * switches to the normal composer as soon as one agent can run, or when the
 * user continues anyway.
 */
export function ConnectAgentCard({ agents }: { agents: FirstRunAgents }) {
  const rows = CARD_PROVIDERS.filter((p) => agents.providers.includes(p));
  return (
    // The whole card is the backdrop's quiet ground: the agent rows have no
    // surface of their own to read against.
    <div className={cn(CHAT_COLUMN, "flex flex-col gap-7")} data-testid="connect-agent" data-backdrop-calm>
      <div className="flex flex-col gap-2">
        {/* Only a fresh machine sees this card, so it is also the welcome. */}
        <p className="cm-eyebrow mb-1">Welcome to Codemux</p>
        <h1 className="text-[2rem] font-medium leading-tight tracking-[-0.025em] text-foreground">
          Connect an agent <i className="cm-serif-accent">to start</i>
        </h1>
        <p className="text-body text-pretty text-muted-foreground">
          Codemux runs the coding agents you already use. Set up one, and add more any time.
        </p>
      </div>
      <div className="flex w-full max-w-140 flex-col gap-3.5">
        <ul aria-label="Agents" className="flex w-full flex-col gap-1">
          {rows.map((provider) => (
            <AgentRow key={provider} provider={provider} report={agents.reports[provider]} />
          ))}
          <Row
            logo={<Grid2x2Plus className="size-5 text-muted-foreground" />}
            name="More agents"
            detail="Cursor, Grok, Antigravity, Hermes, or any ACP agent"
          >
            <Button variant="secondary" size="sm" onClick={openProvidersSettings}>
              Browse agents
            </Button>
          </Row>
        </ul>
        <div className="flex flex-col items-start gap-1.5 pl-8.5">
          <p className="text-label text-pretty text-subtle-foreground">
            Sign in and Install open a terminal. Install only types the command; nothing runs until
            you press Enter.
          </p>
          {/* Detection can be wrong (an agent on a PATH the probe can't see,
              a sign-in it can't read), so the card is never a dead end. */}
          <button
            type="button"
            onClick={dismissConnectAgent}
            className="h-6 rounded-sm text-label font-medium text-foreground underline decoration-line-strong underline-offset-3 transition-[text-decoration-color] duration-100 hover:decoration-foreground"
          >
            Continue anyway
          </button>
        </div>
      </div>
    </div>
  );
}

function AgentRow({
  provider,
  report,
}: {
  provider: AgentChatProviderKind;
  report: ProviderHealthReport | undefined;
}) {
  const name = AGENT_NAME[provider];
  const chatGpt = useChatGptStore((s) => s.status?.phase);
  const accounts = useProviderAccounts((s) => s.accounts);
  const defaults = useProviderAccounts((s) => s.defaults);
  const [opening, setOpening] = useState(false);
  if (!report) return null;
  const readiness = newChatReadiness(provider, report, accounts, defaults);
  const defaultSignedOut = accounts && defaultAccountSignedIn(accounts, defaults, provider) === false;

  const run = (action: () => Promise<void>) => {
    setOpening(true);
    void action().finally(() => setOpening(false));
  };

  let detail: string;
  let action: ReactNode = null;
  if (readiness === "ready") {
    detail = report.auth_label ? `Ready · ${report.auth_label}` : "Ready";
  } else if (readiness === "not_installed") {
    detail = provider === "opencode" ? "Not installed · has free models" : "Not installed";
    action = (
      // Install only types a command into a terminal: a secondary step, so
      // the one ink-filled button on the card stays the sign-in.
      <Button variant="outline" size="sm" disabled={opening} onClick={() => run(() => installProvider(provider, name))}>
        Install
      </Button>
    );
  } else if (defaultSignedOut) {
    // The CLI login command would sign in a different account. Settings
    // offers sign-in for the selected extra account or a new default.
    detail = "Default account · not signed in";
    action = <Button size="sm" onClick={openProvidersSettings}>Set up</Button>;
  } else if (report.login_command) {
    detail = "Installed · not signed in";
    action = (
      <Button
        size="sm"
        disabled={opening}
        onClick={() => run(() => signInToProvider(provider, report.login_command, null))}
      >
        Sign in
      </Button>
    );
  } else {
    detail = "Installed · needs setup";
    action = (
      <Button size="sm" onClick={openProvidersSettings}>
        Set up
      </Button>
    );
  }

  // A ChatGPT plan signs Codex in without a separate account; the CLI is
  // still what runs, so Install stays next to it. Sign-in finishes in the
  // browser, so its errors arrive later, through the store.
  let planAction: ReactNode = null;
  let planErrors: ReactNode = null;
  if (provider === "codex" && readiness !== "ready") {
    planErrors = (
      <div className="flex flex-col items-start gap-1 pt-1 pl-8.5 empty:hidden">
        <ChatGptConnectionErrors />
      </div>
    );
    if (chatGpt === "connected") {
      detail = `${detail} · ChatGPT plan connected`;
    } else if (chatGpt === "pending") {
      detail = "Finish signing in in your browser";
      planAction = (
        <Button variant="secondary" size="sm" onClick={() => void useChatGptStore.getState().cancel()}>
          Cancel
        </Button>
      );
    } else {
      planAction = (
        <Button variant="secondary" size="sm" onClick={() => void useChatGptStore.getState().start(null)}>
          Use ChatGPT plan
        </Button>
      );
    }
  }

  return (
    <Row
      logo={<ProviderLogo provider={provider} className="size-5" />}
      name={name}
      detail={detail}
      ready={readiness === "ready"}
      title={report.message ?? undefined}
      testId={`connect-agent-${provider}`}
      below={planErrors}
    >
      {planAction}
      {action}
    </Row>
  );
}

function Row({
  logo,
  name,
  detail,
  ready = false,
  title,
  testId,
  below,
  children,
}: {
  logo: ReactNode;
  name: string;
  detail: string;
  /** A ready agent's line reads in the secondary ink, the rest quiet. */
  ready?: boolean;
  title?: string;
  testId?: string;
  /** Under the row, aligned with its text. */
  below?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li data-testid={testId}>
      <div className="flex min-h-12.5 items-center gap-3.5">
        <span aria-hidden className="flex w-5 shrink-0 justify-center">{logo}</span>
        <div className="min-w-0 flex-1" title={title}>
          <div className="text-body font-semibold text-foreground">{name}</div>
          <div className={cn("truncate text-label", ready ? "text-muted-foreground" : "text-subtle-foreground")}>
            {detail}
          </div>
        </div>
        <div className="flex shrink-0 items-center gap-1">{children}</div>
      </div>
      {below}
    </li>
  );
}
