import type { ReactNode } from "react";
import { LandingBackdropHost } from "@/contrib/react/landing-backdrop";
import { Slot } from "@/contrib/react/slot";
import { LANDING_BELOW_COMPOSER_AREA } from "@/sdk/areas";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import type { AgentChatProviderKind } from "@/tauri/types";
import { AgentStatusLine } from "./AgentStatusLine";
import { ConnectAgentCard } from "./ConnectAgentCard";
import { FirstProjectActions } from "./FirstProjectActions";
import {
  useFirstRun,
  useFirstRunAgents,
  useReprobeOnReturn,
  useShowProjectActions,
} from "./first-run-agents";
import { LocalSessionImportEntry } from "./LocalSessionImportEntry";
import { CHAT_COLUMN } from "./chat-column";
import { cn } from "@/lib/utils";

interface Props {
  composer: ReactNode;
  /** The composer's provider. Given only by the draft surface for a
   *  thread on this machine; with it, a first run (no projects yet) says
   *  which agents are ready here, and asks to connect one when none is. */
  agents?: { selected: AgentChatProviderKind };
  /** A project was opened from the zero-project actions below. */
  onProjectOpened?: (projectPath: string) => void;
  /** The workspace this landing will run in, for plugin areas. */
  workspaceId?: string | null;
}

/**
 * Empty-state landing for the chat surface. Per the chat-ui skill,
 * this is the sole place inside the chat feature that may exceed
 * prose size — one marquee headline above the composer, no grid of
 * example prompts, no marketing copy. The composer is the invitation.
 *
 * With no project open, project tiles sit under the composer: this
 * landing replaces the full-screen Open Project page under lazy workspace
 * creation, so it has to offer the same ways in. On a first run (the
 * session started with nothing open) a status line also says which agents
 * can run here; when none can, the headline and composer give way to a card
 * that connects one.
 */
export function ChatHomeLanding({
  composer,
  agents,
  onProjectOpened,
  workspaceId = null,
}: Props) {
  const firstRun = useFirstRun();
  const showProjectActions = useShowProjectActions();
  const checkAgents = !!agents && firstRun && !isRemoteClient();
  const firstRunAgents = useFirstRunAgents(checkAgents);
  const connectAgent = checkAgents && firstRunAgents.needsAgent;
  useReprobeOnReturn(firstRunAgents.providers, connectAgent);

  return (
    // `my-auto` on the column centres it while it fits and lets it scroll
    // from the top in a short pane, where flex centring would clip the
    // headline off the top.
    <LandingBackdropHost>
    <div
      // The project picker hands focus to this landing's composer.
      data-chat-landing
      className="@container flex h-full w-full flex-col items-center overflow-x-hidden overflow-y-auto"
    >
      <div className="my-auto flex w-full flex-col items-center gap-5 pt-6 pb-16">
        {connectAgent ? (
          <ConnectAgentCard agents={firstRunAgents} />
        ) : (
        <>
        <h1
          className={cn(CHAT_COLUMN, "text-center text-[1.875rem] font-medium leading-tight tracking-tight text-foreground")}
          data-backdrop-calm
        >
          What should we work on?
        </h1>
        {/* The project actions sit under the composer, so they read as
            part of the same start step. */}
        <div className="flex w-full flex-col items-center gap-5">
          {/* The composer carries the shared column rails itself (see
              chat-column.ts), so the landing box lines up with the
              mid-conversation composer at every pane width. */}
          {composer}
          {showProjectActions && (
            <FirstProjectActions onProjectOpened={onProjectOpened} />
          )}
          <Slot area={LANDING_BELOW_COMPOSER_AREA} props={{ workspaceId }} variant="block" />
        </div>
        {checkAgents && (
          <AgentStatusLine agents={firstRunAgents} selected={agents.selected} />
        )}
        </>
        )}
        <LocalSessionImportEntry firstRun />
      </div>
    </div>
    </LandingBackdropHost>
  );
}
