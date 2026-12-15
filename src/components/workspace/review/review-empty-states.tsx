import type { ReactNode } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { toast } from "@/lib/toast";
import { cn } from "@/lib/utils";
import { Empty, EmptyActions, EmptyDescription, EmptyTitle } from "@/components/ui/empty";
import {
  btnCard,
  btnEmberSolid,
  plural,
  spinnerRing,
  tzBody,
  tzMetaNum,
} from "./review-ui";
import type { ProviderPresentation } from "@/lib/source-control";

interface EmptyStateProps {
  title: string;
  body: ReactNode;
  actions: ReactNode;
  testId: string;
}

function EmptyState({ title, body, actions, testId }: EmptyStateProps) {
  return (
    <Empty align="start" className="gap-2 py-5 pr-4 pl-4.5" data-testid={testId}>
      <EmptyTitle className="text-body-lg font-semibold text-foreground">{title}</EmptyTitle>
      <EmptyDescription className={cn("max-w-none leading-relaxed text-muted-foreground", tzBody)}>
        {body}
      </EmptyDescription>
      <EmptyActions className="mt-1.5 gap-2">{actions}</EmptyActions>
    </Empty>
  );
}

const Mono = ({ children }: { children: ReactNode }) => (
  <span className={cn("font-mono", tzMetaNum)}>{children}</span>
);

export function NoPullRequestState({
  branch,
  baseBranch,
  commitsAhead,
  provider,
  onCreate,
  onViewCommits,
}: {
  branch: string | null;
  baseBranch: string;
  commitsAhead: number;
  provider: ProviderPresentation;
  onCreate: () => void;
  onViewCommits: () => void;
}) {
  return (
    <EmptyState
      testId="empty-no-pr"
      title={`No ${provider.noun} yet`}
      body={
        <>
          <Mono>{branch ?? "This branch"}</Mono> is pushed
          {commitsAhead > 0 && (
            <>
              {" "}
              and {plural(commitsAhead, "commit")} ahead of <Mono>{baseBranch}</Mono>
            </>
          )}
          .
        </>
      }
      actions={
        <>
          <button type="button" className={btnEmberSolid} onClick={onCreate}>
            Open a {provider.noun}
          </button>
          <button type="button" className={btnCard} onClick={onViewCommits}>
            View commits
          </button>
        </>
      }
    />
  );
}

export function BranchLocalOnlyState({
  changedFiles,
  onCommitAndPush,
  onOpenChanges,
  pushOnly,
  pushing = false,
}: {
  changedFiles: number;
  onCommitAndPush: () => void;
  onOpenChanges: () => void;
  pushOnly: boolean;
  pushing?: boolean;
}) {
  return (
    <EmptyState
      testId="empty-local-only"
      title="Nothing pushed yet"
      body={
        <>
          This branch exists only on this machine.
          {changedFiles > 0 && <> {plural(changedFiles, "file")} have uncommitted changes.</>}
        </>
      }
      actions={
        <>
          <button
            type="button"
            className={btnEmberSolid}
            onClick={onCommitAndPush}
            disabled={pushing}
          >
            {pushing ? (
              <>
                <span aria-hidden className={spinnerRing} />
                Pushing
              </>
            ) : pushOnly ? (
              "Push branch"
            ) : (
              "Commit and push"
            )}
          </button>
          <button type="button" className={btnCard} onClick={onOpenChanges}>
            Changes
          </button>
        </>
      }
    />
  );
}

function CheckAgainButton({ onRecheck }: { onRecheck?: () => void }) {
  if (!onRecheck) return null;
  return (
    <button type="button" className={btnCard} onClick={onRecheck}>
      Check again
    </button>
  );
}

export function SignedOutState({
  provider,
  onRecheck,
}: {
  provider: ProviderPresentation;
  onRecheck?: () => void;
}) {
  const command = provider.loginCommand;
  const copyCommand = () => {
    if (!command) return;
    navigator.clipboard
      .writeText(command)
      .then(() =>
        toast.success(
          `Copied — run \`${command}\` in a terminal. This panel updates once you're signed in.`,
        ),
      )
      .catch(() => toast.error("Couldn't copy the command"));
  };
  return (
    <EmptyState
      testId="empty-signed-out"
      title={`Sign in to ${provider.name}`}
      body="Reviewing needs a signed-in host. Everything else in this workspace keeps working."
      actions={
        <>
          {command && (
            <button type="button" className={btnEmberSolid} onClick={copyCommand}>
              Sign in
            </button>
          )}
          <CheckAgainButton onRecheck={onRecheck} />
          {command && <Mono>{command}</Mono>}
        </>
      }
    />
  );
}

export function CliMissingState({
  provider,
  onRecheck,
}: {
  provider: ProviderPresentation;
  onRecheck?: () => void;
}) {
  return (
    <EmptyState
      testId="empty-cli-missing"
      title={`${provider.cliLabel ?? "The host CLI"} isn't installed`}
      body={
        <>
          Codemux talks to {provider.name} through <Mono>{provider.cli}</Mono>. Everything
          else in this workspace keeps working.
        </>
      }
      actions={
        <>
          {provider.installUrl && (
            <button
              type="button"
              className={btnEmberSolid}
              onClick={() => {
                const url = /^https?:\/\//.test(provider.installUrl!)
                  ? provider.installUrl!
                  : `https://${provider.installUrl}`;
                openUrl(url).catch((err) => toast.failure("Couldn't open the link", err));
              }}
            >
              Install {provider.cli}
            </button>
          )}
          <CheckAgainButton onRecheck={onRecheck} />
        </>
      }
    />
  );
}

export function NoRemoteState({
  onOpenChanges,
  onRecheck,
}: {
  onOpenChanges: () => void;
  onRecheck?: () => void;
}) {
  return (
    <EmptyState
      testId="empty-no-remote"
      title="This repository has no remote yet"
      body="Changes stay on this machine. Add a remote to open pull requests and review them here."
      actions={
        <>
          <button type="button" className={btnEmberSolid} onClick={onOpenChanges}>
            Review changes
          </button>
          <CheckAgainButton onRecheck={onRecheck} />
          <Mono>git remote add origin &lt;url&gt;</Mono>
        </>
      }
    />
  );
}

export function RepoUnreachableState({
  repoSlug,
  provider,
  onRetry,
}: {
  repoSlug: string | null;
  provider: ProviderPresentation;
  onRetry: () => void;
}) {
  return (
    <EmptyState
      testId="empty-unreachable"
      title="Can't reach this repository"
      body={
        <>
          Your account can't see {repoSlug ? <Mono>{repoSlug}</Mono> : "this repository"}. It
          may be private, or the token may lack <Mono>repo</Mono> scope.
        </>
      }
      actions={
        <>
          <button type="button" className={btnEmberSolid} onClick={onRetry}>
            Retry
          </button>
          <Mono>{provider.cli} auth status</Mono>
        </>
      }
    />
  );
}

/**
 * A host Codemux has no adapter for.
 *
 * Two shapes, because two different things are true. When detection
 * named a product ("Bitbucket"), say so — the user knows what they're
 * on and wants to know when it lands. When it named nothing, or named a
 * product we *do* support but the checkout isn't served by it, don't
 * borrow a vendor's name for a repository it has nothing to do with.
 */
export function UnsupportedHostState({
  provider,
  url,
}: {
  provider: ProviderPresentation;
  url: string | null;
}) {
  const namedProduct = !provider.supported && provider.kind !== "unknown";
  return (
    <EmptyState
      testId="empty-unsupported"
      title={
        namedProduct
          ? `${provider.name}, read-only`
          : "No supported source control host for this repository"
      }
      body={
        namedProduct
          ? "Codemux can see this repository but can't review or merge it here yet."
          : "Codemux reviews and merges on GitHub and GitLab. Everything else in this workspace keeps working."
      }
      actions={
        url ? (
          <button
            type="button"
            className={btnCard}
            onClick={() => {
              openUrl(url).catch((err) => toast.failure("Couldn't open the link", err));
            }}
          >
            Open in browser
          </button>
        ) : null
      }
    />
  );
}
