/**
 * Opening a pull request from a branch an agent just wrote.
 *
 * The premise of this surface is that the form already has the answers.
 * Four commits exist in this workspace; between them they contain a
 * title, a description, and often the verification the reviewer is going
 * to ask about. An empty box would be asking the user to retype what is
 * sitting in `git log`.
 *
 * So the fields arrive filled in — and the moment the user touches one,
 * the claim that it was drafted from their commits comes off it. The
 * note is a statement about where the words came from, not decoration on
 * a text field.
 *
 * **Write with agent** goes further when the commits are terse: the
 * utility agent (the one that writes commit messages) reads the commits,
 * the diff and the repository's template, and its title and description
 * land in the two fields. The note then says the agent drafted them.
 *
 * What isn't here, and why:
 *
 * - **+ label.** `create_pull_request` takes no labels at any layer
 *   (path, title, body, base, draft), and neither adapter's create
 *   accepts them. Rather than a chip that collects labels and drops
 *   them, the chip is absent until the backend can carry them.
 */

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ChevronLeft, ChevronRight, Sparkles, X } from "lucide-react";

import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import {
  createPullRequest,
  generateAiPrDescription,
  getGitBranchInfo,
  getGitStatus,
  gitCommitsAhead,
  gitPushChanges,
  listBranches,
  listDirectory,
  readFile,
  requestPrReview,
} from "@/tauri/commands";
import type { CommitSummary, PullRequestInfo } from "@/tauri/types";
import {
  draftBody,
  draftTitle,
  GITHUB_TEMPLATE_PATHS,
  GITLAB_TEMPLATE_DIR,
  joinPath,
  type DraftSource,
} from "@/lib/pr-draft";
import type { ProviderPresentation } from "@/lib/source-control";
import { modEnterLabel } from "@/lib/keybind-utils";
import { toast } from "@/lib/toast";
import { aiTextCliSelection, utilitySelectionFromStores } from "@/lib/utility-agent";
import { useAppStore } from "@/stores/app-store";
import { cn } from "@/lib/utils";
import { StatusSymbol } from "@/components/ui/status-indicator";
import {
  btnCard,
  btnEmberSolid,
  plural,
  tzBody,
  tzMeta,
  tzMetaNum,
  tzPanelHeader,
  tzRowTitle,
} from "./review-ui";
import { Spinner } from "@/components/ui/spinner";

const MAX_COMMITS = 50;

async function loadRepoTemplate(
  root: string,
  providerKind: string,
): Promise<string | null> {
  if (providerKind === "gitlab") {
    const dir = joinPath(root, GITLAB_TEMPLATE_DIR);
    const entries = await listDirectory(dir, false).catch(() => []);
    const first = entries.find((entry) => /\.(md|txt)$/i.test(entry.name));
    if (first) {
      const body = await readFile(joinPath(dir, first.name)).catch(() => null);
      if (body?.trim()) return body;
    }
  }
  for (const candidate of GITHUB_TEMPLATE_PATHS) {
    const body = await readFile(joinPath(root, candidate)).catch(() => null);
    if (body?.trim()) return body;
  }
  return null;
}

const LABEL =
  "text-caption font-medium text-subtle-foreground";

const FIELD =
  `w-full rounded-md border border-line-strong bg-popover px-2.5 py-2 ${tzRowTitle} text-foreground ` +
  "outline-none transition-colors duration-150 placeholder:text-subtle-foreground " +
  "focus-visible:ring-2 focus-visible:ring-ring/60";

const CHIP =
  "inline-flex h-6.5 shrink-0 items-center gap-1.5 rounded-sm border-0 bg-transparent px-2 " +
  `${tzMeta} font-medium text-foreground transition-colors duration-100 hover:bg-sel ` +
  "disabled:text-subtle-foreground outline-none focus-visible:ring-2 focus-visible:ring-ring/60";

const DASHED_CHIP =
  "inline-flex h-6.5 shrink-0 items-center gap-1 rounded-sm border-0 " +
  `px-2 ${tzBody} text-muted-foreground transition-colors duration-100 ` +
  "hover:bg-sel hover:text-foreground outline-none " +
  "focus-visible:ring-2 focus-visible:ring-ring/60";

export interface CreatePrFormProps {
  cwd: string;
  projectRoot: string;
  branchName: string | null;
  defaultBranch: string | null;
  provider: ProviderPresentation;
  onCreated: (pr: PullRequestInfo) => void;
  onCancel: () => void;
  onOpenChanges: () => void;
}

export function CreatePrForm({
  cwd,
  projectRoot,
  branchName,
  defaultBranch,
  provider,
  onCreated,
  onCancel,
  onOpenChanges,
}: CreatePrFormProps) {
  const [baseBranch, setBaseBranch] = useState(defaultBranch ?? "main");
  const [branches, setBranches] = useState<string[]>([]);
  const [commits, setCommits] = useState<CommitSummary[]>([]);

  const [title, setTitle] = useState("");
  const [body, setBody] = useState("");
  const [titleSource, setTitleSource] = useState<DraftSource>("none");
  const [titleEdited, setTitleEdited] = useState(false);
  const [bodyEdited, setBodyEdited] = useState(false);

  const [template, setTemplate] = useState<string | null>(null);
  const [reviewers, setReviewers] = useState<string[]>([]);
  const [reviewerDraft, setReviewerDraft] = useState<string | null>(null);
  const [dirtyFiles, setDirtyFiles] = useState(0);
  const [hasUpstream, setHasUpstream] = useState<boolean | null>(null);

  const [busy, setBusy] = useState<null | "create" | "draft">(null);
  const [error, setError] = useState<string | null>(null);

  const [writing, setWriting] = useState(false);
  const [agentDrafted, setAgentDrafted] = useState(false);
  const [showCommits, setShowCommits] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);

  const reviewerInputRef = useRef<HTMLInputElement>(null);
  const bodyRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    let cancelled = false;
    listBranches(cwd, false)
      .then((list) => !cancelled && setBranches(list))
      .catch(() => {});
    getGitStatus(cwd)
      .then((files) => !cancelled && setDirtyFiles(files.length))
      .catch(() => {});
    getGitBranchInfo(cwd)
      .then((info) => !cancelled && setHasUpstream(info.has_upstream))
      .catch(() => !cancelled && setHasUpstream(null));
    loadRepoTemplate(projectRoot, provider.kind)
      .then((found) => !cancelled && setTemplate(found))
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [cwd, projectRoot, provider.kind]);

  useEffect(() => {
    let cancelled = false;
    gitCommitsAhead(cwd, baseBranch, MAX_COMMITS)
      .then((list) => !cancelled && setCommits(list))
      .catch(() => !cancelled && setCommits([]));
    return () => {
      cancelled = true;
    };
  }, [cwd, baseBranch]);

  const drafted = useMemo(
    () => ({ title: draftTitle(commits, branchName), body: draftBody(commits) }),
    [commits, branchName],
  );

  useEffect(() => {
    if (!titleEdited) {
      setTitle(drafted.title.value);
      setTitleSource(drafted.title.source);
    }
    if (!bodyEdited) setBody(drafted.body.value);
  }, [drafted, titleEdited, bodyEdited]);

  const create = useCallback(
    async (draft: boolean) => {
      if (!title.trim() || busy) return;
      setBusy(draft ? "draft" : "create");
      setError(null);
      try {
        // The caption promises this, so it happens whether or not the
        // branch has ever been pushed — `--set-upstream` only when there
        // is no upstream to push to.
        await gitPushChanges(cwd, hasUpstream === false);

        const pr = await createPullRequest(
          cwd,
          title.trim(),
          body.trim(),
          baseBranch,
          draft,
        );

        const failed: string[] = [];
        for (const reviewer of reviewers) {
          await requestPrReview(cwd, pr.number, reviewer).catch(() =>
            failed.push(reviewer),
          );
        }
        if (failed.length > 0) {
          toast.warning(
            `${provider.nounTitle} created — couldn't request ${failed.join(", ")}`,
          );
        }

        onCreated(pr);
      } catch (err) {
        setError(String(err));
      } finally {
        setBusy(null);
      }
    },
    [title, body, baseBranch, busy, cwd, hasUpstream, reviewers, provider, onCreated],
  );

  const writeWithAgent = useCallback(async () => {
    if (writing) return;
    setWriting(true);
    setError(null);
    const { cli, model } = aiTextCliSelection(
      useAppStore.getState().appState?.config,
      utilitySelectionFromStores(),
    );
    try {
      const draft = await generateAiPrDescription(cwd, baseBranch, template, cli, model);
      if (!mounted.current) return;
      setTitle(draft.title);
      setBody(draft.body);
      setTitleEdited(true);
      setBodyEdited(true);
      setAgentDrafted(true);
    } catch (err) {
      if (mounted.current) setError(`The agent couldn't write a description: ${String(err)}`);
    } finally {
      if (mounted.current) setWriting(false);
    }
  }, [writing, cwd, baseBranch, template]);

  const addReviewer = () => {
    const handle = (reviewerDraft ?? "").trim().replace(/^@/, "");
    if (handle && !reviewers.includes(handle)) setReviewers([...reviewers, handle]);
    setReviewerDraft(null);
  };

  const draftedNote = agentDrafted
    ? "drafted by agent"
    : !titleEdited && titleSource === "commits"
      ? "drafted from your commits"
      : null;
  const commitCount = commits.length;

  return (
    <div className="flex flex-col" data-testid="create-pr-form">
      <div className="flex flex-col gap-1.5 pt-2 pr-2.5 pb-2 pl-4.5">
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            aria-label="Back"
            onClick={onCancel}
            className="-ml-1 flex size-5 shrink-0 items-center justify-center rounded-sm text-muted-foreground transition-colors duration-150 hover:bg-sel hover:text-foreground"
          >
            <ChevronLeft className="size-3.5" />
          </button>
          <span className={`flex-1 ${tzPanelHeader} font-semibold text-foreground`}>
            New {provider.noun}
          </span>
          {commitCount > 0 && (
            <button
              type="button"
              data-testid="create-pr-commits-toggle"
              aria-expanded={showCommits}
              aria-controls="create-pr-commits"
              onClick={() => setShowCommits((v) => !v)}
              className={`flex shrink-0 items-center gap-1 rounded-sm px-1 ${tzMetaNum} text-muted-foreground transition-colors duration-100 hover:bg-sel hover:text-foreground`}
            >
              {plural(commitCount, "commit")}
              <ChevronRight
                className={cn(
                  "size-3 transition-transform duration-150",
                  showCommits && "rotate-90",
                )}
              />
            </button>
          )}
        </div>
        <div
          className={`flex min-w-0 items-center gap-1.5 font-mono ${tzMetaNum} text-muted-foreground`}
        >
          <span
            dir="rtl"
            className="min-w-0 truncate text-left text-muted-foreground"
            title={branchName ?? undefined}
          >
            {branchName ?? "this branch"}
          </span>
          <span className="shrink-0 font-sans text-subtle-foreground">into</span>
          <Select value={baseBranch} onValueChange={setBaseBranch}>
            <SelectTrigger
              aria-label="Base branch"
              data-testid="create-pr-base"
              className={`h-auto shrink-0 gap-1 border-0 bg-transparent p-0 font-mono ${tzMetaNum} text-muted-foreground shadow-none data-[size=default]:h-auto hover:text-foreground dark:bg-transparent dark:hover:bg-transparent [&_svg]:size-3`}
            >
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(branches.includes(baseBranch) ? branches : [baseBranch, ...branches]).map(
                (branch) => (
                  <SelectItem key={branch} value={branch} className="font-mono text-label">
                    {branch}
                  </SelectItem>
                ),
              )}
            </SelectContent>
          </Select>
        </div>
        {showCommits && commitCount > 0 && (
          <ol
            id="create-pr-commits"
            data-testid="create-pr-commits"
            className="flex max-h-40 flex-col gap-0.5 overflow-y-auto thin-scrollbar"
          >
            {commits.map((commit) => (
              <li key={commit.short_hash} className={`flex min-w-0 gap-2 ${tzMeta}`}>
                <span className="shrink-0 font-mono text-muted-foreground">
                  {commit.short_hash}
                </span>
                <span className="min-w-0 truncate text-foreground" title={commit.subject}>
                  {commit.subject}
                </span>
              </li>
            ))}
          </ol>
        )}
      </div>

      <div className="flex flex-col gap-4 pt-2 pr-2.5 pb-3 pl-4.5">
        <div className="flex flex-col gap-1.5">
          <div className="flex items-center gap-1.5">
            <label className={`${LABEL} flex-1`} htmlFor="create-pr-title">
              Title
            </label>
            {draftedNote && !writing && (
              <span
                data-testid="create-pr-drafted-note"
                className={`flex items-center gap-1.5 ${tzMeta} text-subtle-foreground`}
              >
                {draftedNote}
              </span>
            )}
          </div>
          <input
            id="create-pr-title"
            className={cn(FIELD, writing && "text-muted-foreground")}
            value={title}
            placeholder={`${provider.nounTitle} title`}
            readOnly={writing}
            aria-busy={writing}
            onChange={(event) => {
              setTitleEdited(true);
              setAgentDrafted(false);
              setTitle(event.target.value);
            }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.nativeEvent.isComposing) return;
              event.preventDefault();
              if (event.metaKey || event.ctrlKey) {
                if (!writing) void create(false);
              } else {
                bodyRef.current?.focus();
              }
            }}
          />
        </div>

        <div className="flex flex-col gap-1.5">
          <label className={LABEL} htmlFor="create-pr-body">
            Description
          </label>
          <div className="relative">
            <textarea
              id="create-pr-body"
              ref={bodyRef}
              className={cn(
                `${FIELD} min-h-[126px] resize-y leading-relaxed`,
                writing && "text-transparent",
              )}
              value={body}
              placeholder={writing ? "" : "What this changes, and how you checked."}
              readOnly={writing}
              aria-busy={writing}
              onChange={(event) => {
                setBodyEdited(true);
                setAgentDrafted(false);
                setBody(event.target.value);
              }}
              onKeyDown={(event) => {
                if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
                  event.preventDefault();
                  if (!writing) void create(false);
                }
              }}
            />
            {writing && (
              <span
                data-testid="create-pr-writing"
                aria-live="polite"
                className={`shimmer pointer-events-none absolute left-2.5 top-2 ${tzRowTitle}`}
              >
                Reading the commits and the diff…
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <button
              type="button"
              className={CHIP}
              data-testid="create-pr-write-with-agent"
              disabled={writing || busy != null}
              onClick={() => void writeWithAgent()}
            >
              {writing ? (
                <Spinner className="size-3" aria-hidden />
              ) : (
                <Sparkles className="size-3" />
              )}
              {writing ? "Writing" : "Write with agent"}
            </button>
            {template && (
              <button
                type="button"
                className={CHIP}
                data-testid="create-pr-template"
                disabled={writing}
                onClick={() => {
                  setBodyEdited(true);
                  setAgentDrafted(false);
                  setBody((current) =>
                    current.trim() ? `${template.trim()}\n\n${current}` : template,
                  );
                }}
              >
                Use repo template
              </button>
            )}
          </div>
        </div>

        <div className="flex flex-wrap items-center gap-1.5">
          {reviewers.map((reviewer) => (
            <span
              key={reviewer}
              className={`inline-flex h-6.5 items-center gap-1.5 rounded-sm px-2 shadow-[inset_0_0_0_1px_var(--color-line-strong)] ${tzBody} text-foreground`}
            >
              {reviewer}
              <button
                type="button"
                aria-label={`Remove ${reviewer}`}
                className="text-muted-foreground transition-colors duration-150 hover:text-foreground"
                onClick={() => setReviewers(reviewers.filter((r) => r !== reviewer))}
              >
                <X className="size-3" />
              </button>
            </span>
          ))}
          {reviewerDraft == null ? (
            <button
              type="button"
              className={DASHED_CHIP}
              data-testid="create-pr-add-reviewer"
              onClick={() => {
                setReviewerDraft("");
                requestAnimationFrame(() => reviewerInputRef.current?.focus());
              }}
            >
              + reviewer
            </button>
          ) : (
            <input
              ref={reviewerInputRef}
              aria-label="Reviewer handle"
              className={`h-6.5 w-28 rounded-sm border border-line-strong bg-popover px-2 ${tzBody} outline-none focus-visible:ring-2 focus-visible:ring-ring/60`}
              value={reviewerDraft}
              placeholder="handle"
              onChange={(event) => setReviewerDraft(event.target.value)}
              onBlur={addReviewer}
              onKeyDown={(event) => {
                if (event.key === "Enter") addReviewer();
                if (event.key === "Escape") setReviewerDraft(null);
              }}
            />
          )}
        </div>

        {dirtyFiles > 0 && (
          <div
            data-testid="create-pr-dirty"
            className="flex items-center gap-2"
          >
            <span className={`flex-1 ${tzBody} text-foreground`}>
              {plural(dirtyFiles, "file")} {dirtyFiles === 1 ? "has" : "have"} uncommitted
              changes
            </span>
            <button type="button" className={CHIP} onClick={onOpenChanges}>
              Review
            </button>
          </div>
        )}

        {error && (
          <div
            data-testid="create-pr-error"
            className="flex items-start gap-2 rounded-md bg-bad-soft px-2.5 py-2"
          >
            <StatusSymbol status="failed" className="mt-0.5" labelled={false} />
            <span className={`flex-1 break-words ${tzBody} text-foreground`}>
              {error} — your title and description are still here.
            </span>
          </div>
        )}
      </div>

      <div className="flex items-center gap-2 pt-1 pr-2.5 pb-3 pl-4.5">
        <span className={`flex-1 ${tzMetaNum} text-subtle-foreground`}>
          Pushes the branch first
        </span>
        <button
          type="button"
          className={`${btnCard} min-w-[58px]`}
          disabled={!title.trim() || busy != null || writing}
          onClick={() => void create(true)}
        >
          {busy === "draft" ? <Spinner className="size-3" aria-hidden /> : null}
          Draft
        </button>
        <button
          type="button"
          className={`${btnEmberSolid} min-w-[68px]`}
          data-testid="create-pr-submit"
          title={`Create (${modEnterLabel()})`}
          disabled={!title.trim() || busy != null || writing}
          onClick={() => void create(false)}
        >
          {busy === "create" ? <Spinner className="size-3" aria-hidden /> : null}
          {busy === "create" ? "Creating" : "Create"}
        </button>
      </div>
    </div>
  );
}
