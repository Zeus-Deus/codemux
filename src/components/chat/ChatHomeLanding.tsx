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
  agents?: { selected: AgentChatProviderKind };
  onProjectOpened?: (projectPath: string) => void;
  workspaceId?: string | null;
}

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
    <LandingBackdropHost>
    <div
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
        <div className="flex w-full flex-col items-center gap-5">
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
