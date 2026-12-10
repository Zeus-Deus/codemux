import "@fontsource/instrument-serif/latin-400-italic.css";
import { useRef, type ReactElement, type ReactNode } from "react";
import { LandingBackdropHost } from "@/contrib/react/landing-backdrop";
import { Slot } from "@/contrib/react/slot";
import { LANDING_BELOW_COMPOSER_AREA } from "@/sdk/areas";
import { ChevronDown, Home } from "lucide-react";
import { useProjectPickerHintStore } from "@/stores/project-picker-hint-store";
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
import { ProjectPickerHint } from "./ProjectPickerHint";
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
  /** Project the new thread will run in. `undefined` keeps the generic
   *  headline (surfaces with no project scope); `null` means no project. */
  projectName?: string | null;
  /** Wraps a project trigger in a project picker: the project name in the
   *  headline, or the "Home" pill under it. Receives the trigger
   *  element and returns it wrapped (e.g. in a popover). */
  projectPicker?: (trigger: ReactElement) => ReactNode;
  /** Shown under a project headline; switches the thread to Home (no
   *  project). */
  onStartWithoutProject?: () => void;
  /** The workspace this landing will run in, for plugin areas. */
  workspaceId?: string | null;
}

/**
 * Empty-state landing for the chat surface. Per the chat-ui skill,
 * this is the sole place inside the chat feature that may exceed
 * prose size — one marquee headline above the composer, no grid of
 * example prompts, no marketing copy. The composer is the invitation.
 *
 * On a new-thread draft the headline is also where the project is
 * chosen; the scope strip under the composer doesn't repeat it.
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
  projectName,
  projectPicker,
  onStartWithoutProject,
  workspaceId = null,
}: Props) {
  const firstRun = useFirstRun();
  const showProjectActions = useShowProjectActions();
  const checkAgents = !!agents && firstRun && !isRemoteClient();
  const firstRunAgents = useFirstRunAgents(checkAgents);
  const connectAgent = checkAgents && firstRunAgents.needsAgent;
  useReprobeOnReturn(firstRunAgents.providers, connectAgent);
  // "or start in Home" unmounts once clicked, and the "Home" picker takes
  // its slot; focus follows so keyboard users don't drop back to the
  // document body.
  const focusNoProjectRef = useRef(false);

  // Until the picker has been opened once, a dotted arrow points at it.
  const hintSeen = useProjectPickerHintStore((s) => s.seen);
  const markHintSeen = useProjectPickerHintStore((s) => s.markSeen);
  const showHint = !!projectPicker && !hintSeen;

  // One question for every new chat, with or without a project picker.
  // The website's voice: a serif italic turn on the question's last word.
  let headline: ReactNode = (
    <>
      What should we work <i className="cm-serif-accent">on?</i>
    </>
  );
  let subline: ReactNode = null;
  // Sits beside the headline, outside it, so the question reads alone.
  let headlineHint: ReactNode = null;
  if (projectName === null) {
    if (projectPicker) {
      subline = (
        <span className="relative inline-flex">
          {projectPicker(
            <button
              type="button"
              ref={(el) => {
                if (el && focusNoProjectRef.current) {
                  focusNoProjectRef.current = false;
                  el.focus();
                }
              }}
              onClick={markHintSeen}
              // Named by what it picks, not its value: a bare "Home" reads
              // as navigation and collides with the sidebar's Home cards.
              aria-label="Project: Home"
              className="inline-flex h-7 items-center gap-1.75 rounded-md bg-sel pr-2 pl-2.25 text-body-sm font-medium text-foreground transition-[background-color] duration-100 hover:bg-line-strong data-[state=open]:bg-line-strong"
            >
              <Home className="size-3.5 text-muted-foreground" aria-hidden />
              Home
              <ChevronDown className="size-3.5 text-subtle-foreground" aria-hidden />
            </button>,
          )}
        </span>
      );
      if (showHint) subline = (
        <>
          {subline}
          <ProjectPickerHint placement="side" />
        </>
      );
    }
  } else if (projectName !== undefined) {
    const name = (
      <button
        type="button"
        onClick={markHintSeen}
        aria-label={`Project: ${projectName}`}
        className="group/project inline-flex h-8.5 max-w-full items-center gap-1.5 rounded-md bg-sel pr-2 pl-2.5 transition-[background-color] duration-100 hover:bg-line-strong data-[state=open]:bg-line-strong"
      >
        <span className="min-w-0 truncate">{projectName}</span>
        <ChevronDown
          className="size-4 shrink-0 text-subtle-foreground transition-colors duration-100 group-hover/project:text-muted-foreground"
          aria-hidden
        />
      </button>
    );
    headline = (
      <>
        What should we build in{" "}
        {projectPicker ? (
          <span className="inline-flex min-w-0 items-center gap-0.75">
            {projectPicker(name)}
            <span aria-hidden>?</span>
          </span>
        ) : (
          <>{projectName}?</>
        )}
      </>
    );
    if (projectPicker && showHint) headlineHint = <ProjectPickerHint placement="below" />;
    if (onStartWithoutProject) {
      subline = (
        <button
          type="button"
          onClick={() => {
            focusNoProjectRef.current = true;
            onStartWithoutProject();
          }}
          className="h-6 text-label text-muted-foreground transition-colors duration-100 hover:text-foreground"
        >
          or start in Home
        </button>
      );
    }
  }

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
        <div className={cn(CHAT_COLUMN, "flex flex-col gap-1.5")} data-backdrop-calm>
          <div className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5">
            <h1 className="flex flex-wrap items-center gap-x-2.5 gap-y-1.5 text-[2rem] font-medium leading-tight tracking-[-0.025em] text-foreground">
              {headline}
            </h1>
            {headlineHint}
          </div>
          {/* Reserved on every project-scoped draft, so the heading stays
              put when the project is dropped or picked. */}
          {projectName !== undefined && (
            <div className="flex h-7 items-center gap-x-2.5" data-testid="landing-subline">
              {subline}
            </div>
          )}
        </div>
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
