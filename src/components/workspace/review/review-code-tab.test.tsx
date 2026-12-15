/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach, afterEach } from "vitest";
import { render, screen, cleanup, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";

const mockGetPrReviewDiff = vi.fn();
const mockSubmitWithComments = vi.fn().mockResolvedValue(undefined);
const mockAddInlineComment = vi.fn().mockResolvedValue(undefined);
const mockGetPrReviewThreads = vi.fn().mockResolvedValue([]);
const mockReadFile = vi.fn();
const mockWriteFile = vi.fn().mockResolvedValue(undefined);

vi.mock("@/tauri/commands", () => ({
  getPrReviewDiff: (...a: unknown[]) => mockGetPrReviewDiff(...a),
  submitPrReviewWithComments: (...a: unknown[]) => mockSubmitWithComments(...a),
  addPrInlineComment: (...a: unknown[]) => mockAddInlineComment(...a),
  getPrReviewThreads: (...a: unknown[]) => mockGetPrReviewThreads(...a),
  readFile: (...a: unknown[]) => mockReadFile(...a),
  writeFile: (...a: unknown[]) => mockWriteFile(...a),
  replyToPrThread: vi.fn().mockResolvedValue(undefined),
  setPrThreadResolved: vi.fn().mockResolvedValue(undefined),
  submitPrReview: vi.fn().mockResolvedValue(undefined),
  mergePullRequest: vi.fn().mockResolvedValue(undefined),
  setPrReady: vi.fn().mockResolvedValue(undefined),
  closePullRequest: vi.fn().mockResolvedValue(undefined),
  updatePullRequest: vi.fn().mockResolvedValue(undefined),
  requestPrReview: vi.fn().mockResolvedValue(undefined),
  getCheckLogExcerpt: vi.fn().mockResolvedValue(""),
  checkoutDefaultBranchInWorkspace: vi.fn().mockResolvedValue("main"),
  gitPullChanges: vi.fn().mockResolvedValue(undefined),
  gitStashPush: vi.fn().mockResolvedValue(undefined),
  dbSetSetting: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@tauri-apps/plugin-opener", () => ({
  openUrl: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/toast", () => ({
  toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

vi.mock("@/lib/pr-checkout", () => ({ checkOutPr: vi.fn().mockResolvedValue(undefined) }));
vi.mock("@/lib/pr-agent-handoff", () => ({
  handOffToAgent: vi.fn().mockResolvedValue({ route: "current", workspaceId: "ws-1" }),
  findWorkspaceForBranch: vi.fn().mockReturnValue(null),
}));

import { ReviewDetail, _resetHeadOidTracking } from "./review-detail";
import { _resetPrDrafts } from "./pr-drafts";
import { useSettingsStore } from "@/stores/settings-store";
import { resolveProvider } from "@/lib/source-control";
import { ALL_OPERATIONS } from "@/lib/provider-auth";

const GITLAB_OPERATIONS = { ...ALL_OPERATIONS, request_changes: false };
const GITLAB_NO_LINE_COMMENTS = { ...GITLAB_OPERATIONS, line_comments: false };
import type { PrReviewThread, PullRequestInfo } from "@/tauri/types";

const SMALL_FILE = [
  "diff --git a/src/a.ts b/src/a.ts",
  "index 111..222 100644",
  "--- a/src/a.ts",
  "+++ b/src/a.ts",
  "@@ -10,3 +10,4 @@ header",
  " const a = 1;",
  "-const b = 2;",
  "+const b = 3;",
  "+const c = 4;",
  " const d = 5;",
].join("\n");

const BINARY_FILE = [
  "diff --git a/icons/app.png b/icons/app.png",
  "index 333..444 100644",
  "Binary files a/icons/app.png and b/icons/app.png differ",
].join("\n");

function bigFile(): string {
  const rows: string[] = [];
  for (let i = 0; i < 1_200; i++) rows.push(`-const x${i} = ${i};`);
  for (let i = 0; i < 1_200; i++) rows.push(`+const x${i} = ${i + 1};`);
  return [
    "diff --git a/src/big.ts b/src/big.ts",
    "--- a/src/big.ts",
    "+++ b/src/big.ts",
    "@@ -1,1200 +1,1200 @@",
    ...rows,
  ].join("\n");
}

const DIFF = [SMALL_FILE, bigFile(), BINARY_FILE].join("\n");

const DIFF_AFTER = [
  [
    "diff --git a/src/a.ts b/src/a.ts",
    "index 111..999 100644",
    "--- a/src/a.ts",
    "+++ b/src/a.ts",
    "@@ -10,3 +10,6 @@ header",
    " const a = 1;",
    "+const zero = 0;",
    "+const half = 0.5;",
    "-const b = 2;",
    "+const b = 3;",
    "+const c = 4 as const;",
    " const d = 5;",
  ].join("\n"),
  bigFile(),
  BINARY_FILE,
].join("\n");

const VIEWER = "mock-dev";

function makePr(over: Partial<PullRequestInfo> = {}): PullRequestInfo {
  return {
    number: 172,
    url: "https://github.com/example/codemux/pull/172",
    state: "OPEN",
    title: "feat: keep unsent drafts in the sidebar",
    head_branch: "agent/drafts",
    base_branch: "main",
    is_draft: false,
    mergeable: "MERGEABLE",
    additions: 1180,
    deletions: 33,
    review_decision: null,
    checks_passing: null,
    updated_at: new Date().toISOString(),
    created_at: null,
    body: "Body.",
    comments: [],
    totalComments: 0,
    author: "someone-else",
    head_ref_oid: "head-one",
    head_repository_owner: "example",
    merge_state_status: "CLEAN",
    changed_files: 3,
    merged_by: null,
    merged_at: null,
    review_requests: [],
    latest_reviews: [],
    ...over,
  };
}

function renderDetail(over: Record<string, unknown> = {}) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false, refetchInterval: false } },
  });
  const props = {
    pr: makePr(),
    checks: [],
    reviews: [],
    inlineComments: [],
    checksLoading: false,
    commentsLoading: false,
    cwd: "/repo",
    workspaceId: "ws-1",
    projectRoot: "/repo",
    provider: resolveProvider("github"),
    operations: ALL_OPERATIONS,
    repoSlug: "example/codemux",
    viewerLogin: VIEWER,
    checkedOutHere: true,
    gitBehind: 0,
    gitDirtyFiles: 0,
    staleAgeMs: null,
    onRefresh: vi.fn(),
    onOpenChanges: vi.fn(),
    ...over,
  };
  const utils = render(
    <QueryClientProvider client={client}>
      <ReviewDetail {...(props as Parameters<typeof ReviewDetail>[0])} />
    </QueryClientProvider>,
  );
  return {
    ...utils,
    rerenderWith: (next: Record<string, unknown>) =>
      utils.rerender(
        <QueryClientProvider client={client}>
          <ReviewDetail {...({ ...props, ...next } as Parameters<typeof ReviewDetail>[0])} />
        </QueryClientProvider>,
      ),
  };
}

async function openCodeTab(user: ReturnType<typeof userEvent.setup>) {
  await user.click(screen.getByTestId("review-tab-code"));
  await screen.findAllByTestId("code-file");
}

const gutter = (id: string) =>
  document.querySelector<HTMLElement>(`[data-diff-line="${id}"]`)!;

const codeFile = (path: string) =>
  screen.getAllByTestId("code-file").find((el) => el.getAttribute("data-file-path") === path)!;

async function addNote(user: ReturnType<typeof userEvent.setup>, line: string, text: string) {
  await user.click(gutter(line));
  await user.type(screen.getByTestId("line-composer-body"), text);
  await user.click(screen.getByTestId("add-to-review"));
}

beforeEach(() => {
  _resetPrDrafts();
  _resetHeadOidTracking();
  mockGetPrReviewDiff.mockReset().mockResolvedValue(DIFF);
  mockSubmitWithComments.mockReset().mockResolvedValue(undefined);
  mockAddInlineComment.mockReset().mockResolvedValue(undefined);
  mockGetPrReviewThreads.mockReset().mockResolvedValue([]);
  mockReadFile.mockReset();
  mockWriteFile.mockReset().mockResolvedValue(undefined);
});

afterEach(cleanup);

describe("the Code tab", () => {
  it("binds each diff request to the head in its query key", async () => {
    const user = userEvent.setup();
    const { rerenderWith } = renderDetail();
    await openCodeTab(user);
    expect(mockGetPrReviewDiff).toHaveBeenLastCalledWith("/repo", 172, "head-one");
    rerenderWith({ pr: makePr({ head_ref_oid: "head-two" }) });
    await waitFor(() => expect(mockGetPrReviewDiff).toHaveBeenLastCalledWith("/repo", 172, "head-two"));
  });

  it("lists every file, holding back binary and 2,000-line files", async () => {
    const user = userEvent.setup();
    renderDetail();
    expect(screen.getByTestId("review-tab-code")).toHaveTextContent("Code3");
    await openCodeTab(user);
    const paths = screen
      .getAllByTestId("code-file")
      .map((el) => el.getAttribute("data-file-path"));
    expect(paths).toEqual(["src/a.ts", "src/big.ts", "icons/app.png"]);

    const binary = codeFile("icons/app.png");
    expect(within(binary).getByTestId("file-not-rendered")).toHaveTextContent("Binary file");
    expect(binary.querySelectorAll("[data-diff-line]")).toHaveLength(0);

    const big = codeFile("src/big.ts");
    expect(within(big).getByTestId("file-too-large")).toHaveTextContent("2,400 changed lines");
    expect(big.querySelectorAll("[data-diff-line]")).toHaveLength(0);
    await user.click(within(big).getByTestId("load-anyway"));
    expect(big.querySelectorAll("[data-diff-line]").length).toBeGreaterThan(100);
  });

  it("starts files collapsed when that is the setting, and opens one on request", async () => {
    useSettingsStore.setState((s) => ({
      settings: { ...s.settings, "diff.file_state": "collapsed" },
    }));
    try {
      const user = userEvent.setup();
      renderDetail();
      await openCodeTab(user);
      const [file] = screen.getAllByTestId("code-file");
      expect(file.querySelectorAll("[data-diff-line]")).toHaveLength(0);
      await user.click(within(file).getByRole("button", { expanded: false }));
      expect(file.querySelectorAll("[data-diff-line]").length).toBeGreaterThan(0);
    } finally {
      useSettingsStore.setState((s) => {
        const { "diff.file_state": _state, ...settings } = s.settings;
        return { settings };
      });
    }
  });
});

describe("selecting lines", () => {
  it("opens the composer on a single line, and escape drops it", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);
    await user.click(gutter("RIGHT:11"));
    expect(screen.getByTestId("line-composer")).toHaveTextContent("line 11");
    expect(document.querySelectorAll('[data-selected="true"]')).toHaveLength(1);
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("line-composer")).toBeNull());
  });

  it("extends to a range on shift-click and records start and end", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);
    await user.click(gutter("RIGHT:11"));
    await user.keyboard("{Shift>}");
    await user.click(gutter("RIGHT:12"));
    await user.keyboard("{/Shift}");

    expect(screen.getByTestId("line-composer")).toHaveTextContent("lines 11–12");
    expect(document.querySelectorAll('[data-selected="true"]')).toHaveLength(2);

    await user.type(screen.getByTestId("line-composer-body"), "Both of these.");
    await user.click(screen.getByTestId("add-to-review"));

    await user.click(screen.getByTestId("open-submit-sheet"));
    await user.type(screen.getByTestId("submit-sheet-body"), "Summary.");
    await user.click(screen.getByTestId("submit-review-confirm"));
    await waitFor(() => expect(mockSubmitWithComments).toHaveBeenCalled());
    const [, , , , comments] = mockSubmitWithComments.mock.calls[0];
    expect(comments[0]).toMatchObject({
      file: "src/a.ts",
      side: "RIGHT",
      line: 12,
      start_line: 11,
    });
  });

  it("keeps what you typed when shift-click widens the range under it", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);
    await user.click(gutter("RIGHT:11"));
    await user.type(screen.getByTestId("line-composer-body"), "Half a thought");

    await user.keyboard("{Shift>}");
    await user.click(gutter("RIGHT:12"));
    await user.keyboard("{/Shift}");

    expect(screen.getByTestId("line-composer")).toHaveTextContent("lines 11–12");
    expect(screen.getByTestId("line-composer-body")).toHaveValue("Half a thought");
  });

  it("starts empty on a different line, rather than carrying the last note over", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);
    await user.click(gutter("RIGHT:11"));
    await user.type(screen.getByTestId("line-composer-body"), "About eleven");

    await user.click(gutter("RIGHT:13"));
    expect(screen.getByTestId("line-composer-body")).toHaveValue("");
  });

  it("anchors a note on a deleted line to the LEFT side", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);
    await addNote(user, "LEFT:11", "Why did this go?");

    await user.click(screen.getByTestId("open-submit-sheet"));
    await user.type(screen.getByTestId("submit-sheet-body"), "Summary.");
    await user.click(screen.getByTestId("submit-review-confirm"));
    await waitFor(() => expect(mockSubmitWithComments).toHaveBeenCalled());
    const [, , , , comments] = mockSubmitWithComments.mock.calls[0];
    expect(comments[0]).toMatchObject({ side: "LEFT", line: 11, start_line: null });
  });

  it("still shows a LEFT context-line note after switching to unified", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);
    await user.click(screen.getByTestId("diff-layout-split"));

    await addNote(user, "LEFT:10", "Context note.");
    expect(screen.getByTestId("pending-note")).toHaveTextContent("Context note.");

    await user.click(screen.getByTestId("diff-layout-unified"));
    expect(screen.getByTestId("pending-note")).toHaveTextContent("Context note.");
  });

  it("posts one comment immediately when asked to", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);
    await user.click(gutter("RIGHT:11"));
    await user.type(screen.getByTestId("line-composer-body"), "Ship it.");
    await user.click(screen.getByTestId("comment-now"));

    await waitFor(() => expect(mockAddInlineComment).toHaveBeenCalled());
    expect(mockAddInlineComment).toHaveBeenCalledWith(
      "/repo",
      172,
      { file: "src/a.ts", body: "Ship it.", side: "RIGHT", line: 11, start_line: null },
      "head-one",
    );
    expect(screen.queryByTestId("draft-footer")).toBeNull();
  });

  it("offers no line composer at all where line comments are undeclared", async () => {
    const user = userEvent.setup();
    renderDetail({
      provider: resolveProvider("gitlab"),
      operations: GITLAB_NO_LINE_COMMENTS,
    });
    await openCodeTab(user);
    await user.click(gutter("RIGHT:11"));
    expect(screen.queryByTestId("add-to-review")).toBeNull();
    expect(screen.queryByTestId("comment-now")).toBeNull();
    expect(gutter("RIGHT:11")).toBeInTheDocument();
  });
});

describe("the pending review", () => {
  it("says 3 pending on 2 files, and survives a walk to Summary and back", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);

    await addNote(user, "RIGHT:11", "One.");
    await addNote(user, "RIGHT:12", "Two.");
    await user.click(within(codeFile("src/big.ts")).getByTestId("load-anyway"));
    await addNote(user, "RIGHT:1", "Three.");

    expect(screen.getByTestId("draft-footer")).toHaveTextContent("3 pending");
    expect(screen.getByTestId("draft-footer")).toHaveTextContent("on 2 files");

    await user.click(screen.getByTestId("review-tab-summary"));
    expect(screen.getByTestId("draft-footer")).toHaveTextContent("3 pending");
    await user.click(screen.getByTestId("review-tab-code"));
    expect(screen.getByTestId("draft-footer")).toHaveTextContent("3 pending");

    expect(await screen.findAllByTestId("pending-note")).toHaveLength(2);
    const bigAgain = codeFile("src/big.ts");
    expect(within(bigAgain).getByTestId("file-pending-count")).toHaveTextContent("1 pending");
    await user.click(within(bigAgain).getByTestId("load-anyway"));
    expect(screen.getAllByTestId("pending-note")).toHaveLength(3);
  }, 20_000);

  it("shows the note inline, counts it, and asks before discarding it", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);
    await addNote(user, "RIGHT:11", "Name this constant.");

    expect(screen.getByTestId("pending-note")).toHaveTextContent("Name this constant.");
    const footer = screen.getByTestId("draft-footer");
    expect(footer).toHaveTextContent("1 pending");
    expect(footer).toHaveTextContent("on 1 file · not visible to anyone yet");

    await user.click(screen.getByTestId("discard-drafts"));
    expect(screen.getByTestId("draft-footer")).toHaveTextContent("Discard it?");
    await user.click(screen.getByTestId("discard-confirm"));
    await waitFor(() => expect(screen.queryByTestId("draft-footer")).toBeNull());
    expect(screen.queryByTestId("pending-note")).toBeNull();
  });

  it("keeps each PR's notes to itself", async () => {
    const user = userEvent.setup();
    const { rerenderWith } = renderDetail();
    await openCodeTab(user);
    await addNote(user, "RIGHT:11", "On 172.");

    rerenderWith({ pr: makePr({ number: 285, head_ref_oid: "other-head" }) });
    await waitFor(() => expect(screen.queryByTestId("draft-footer")).toBeNull());

    rerenderWith({ pr: makePr() });
    await waitFor(() =>
      expect(screen.getByTestId("draft-footer")).toHaveTextContent("1 pending"),
    );
  });

  it("does not carry an unfinished composer over to another PR", async () => {
    const user = userEvent.setup();
    const { rerenderWith } = renderDetail();
    await openCodeTab(user);
    await user.click(gutter("RIGHT:11"));
    await user.type(screen.getByTestId("line-composer-body"), "Meant for 172.");

    rerenderWith({ pr: makePr({ number: 285, head_ref_oid: "other-head" }) });
    await openCodeTab(user);
    expect(screen.queryByTestId("line-composer")).toBeNull();

    await user.click(gutter("RIGHT:11"));
    expect(screen.getByTestId("line-composer-body")).toHaveValue("");
  });
});

describe("submitting", () => {
  async function withOneNote(user: ReturnType<typeof userEvent.setup>) {
    await openCodeTab(user);
    await addNote(user, "RIGHT:11", "Name this constant.");
  }

  it("sends verdict, body and notes as one request", async () => {
    const user = userEvent.setup();
    renderDetail();
    await withOneNote(user);

    await user.click(screen.getByTestId("open-submit-sheet"));
    expect(screen.getByTestId("submit-sheet-notes")).toHaveTextContent("Name this constant.");
    await user.click(screen.getByTestId("verdict-option-request-changes"));
    await user.type(screen.getByTestId("submit-sheet-body"), "One thing to fix.");
    await user.click(screen.getByTestId("submit-review-confirm"));

    await waitFor(() => expect(mockSubmitWithComments).toHaveBeenCalledTimes(1));
    expect(mockSubmitWithComments).toHaveBeenCalledWith(
      "/repo",
      172,
      "request-changes",
      "One thing to fix.",
      [
        {
          file: "src/a.ts",
          body: "Name this constant.",
          side: "RIGHT",
          line: 11,
          start_line: null,
        },
      ],
      "head-one",
    );
    await waitFor(() => expect(screen.queryByTestId("draft-footer")).toBeNull());
  });

  it("sends the pending notes when the verdict comes from the action bar", async () => {
    const user = userEvent.setup();
    renderDetail();
    await withOneNote(user);

    await user.click(screen.getByTestId("verdict-approve"));

    await waitFor(() => expect(mockSubmitWithComments).toHaveBeenCalledTimes(1));
    const [, , verdict, , comments] = mockSubmitWithComments.mock.calls[0];
    expect(verdict).toBe("approve");
    expect(comments).toHaveLength(1);
    expect(comments[0]).toMatchObject({ file: "src/a.ts", line: 11 });
    await waitFor(() => expect(screen.queryByTestId("draft-footer")).toBeNull());
  });

  it("keeps the sheet's body in the draft pool across a reopen", async () => {
    const user = userEvent.setup();
    renderDetail();
    await withOneNote(user);

    await user.click(screen.getByTestId("open-submit-sheet"));
    await user.type(screen.getByTestId("submit-sheet-body"), "Nearly done.");
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByTestId("submit-sheet")).toBeNull());

    await user.click(screen.getByTestId("open-submit-sheet"));
    expect(screen.getByTestId("submit-sheet-body")).toHaveValue("Nearly done.");
  });

  it("won't send a wordless comment, and says why", async () => {
    const user = userEvent.setup();
    renderDetail();
    await withOneNote(user);

    expect(screen.getByTestId("review-primary-action")).toBeDisabled();
    expect(screen.getByTestId("verdict-request-changes")).toBeDisabled();
    expect(screen.getByTestId("verdict-approve")).toBeEnabled();

    await user.click(screen.getByTestId("open-submit-sheet"));
    expect(screen.getByTestId("submit-body-required")).toHaveTextContent(
      "A comment review needs a message.",
    );
    expect(screen.getByTestId("submit-review-confirm")).toBeDisabled();

    await user.type(screen.getByTestId("submit-sheet-body"), "Two small things.");
    expect(screen.queryByTestId("submit-body-required")).toBeNull();
    await user.click(screen.getByTestId("submit-review-confirm"));
    await waitFor(() => expect(mockSubmitWithComments).toHaveBeenCalledTimes(1));
  });

  it("does not offer Request changes on GitLab", async () => {
    const user = userEvent.setup();
    renderDetail({
      provider: resolveProvider("gitlab"),
      operations: GITLAB_OPERATIONS,
    });
    await withOneNote(user);
    await user.click(screen.getByTestId("open-submit-sheet"));
    expect(screen.getByTestId("verdict-option-comment")).toBeInTheDocument();
    expect(screen.getByTestId("verdict-option-approve")).toBeInTheDocument();
    expect(screen.queryByTestId("verdict-option-request-changes")).toBeNull();
  });

  it("keeps the notes and offers Retry when the send fails", async () => {
    const user = userEvent.setup();
    mockSubmitWithComments.mockRejectedValue("host unreachable");
    renderDetail();
    await withOneNote(user);

    await user.click(screen.getByTestId("open-submit-sheet"));
    await user.type(screen.getByTestId("submit-sheet-body"), "Summary.");
    await user.click(screen.getByTestId("submit-review-confirm"));

    const notice = await screen.findByTestId("drift-notice");
    expect(notice).toHaveAttribute("data-drift-kind", "submit-failed");
    expect(notice).toHaveTextContent("host unreachable");
    expect(notice).toHaveTextContent("your 1 note are still here");
    expect(screen.getByTestId("draft-footer")).toHaveTextContent("1 pending");

    mockSubmitWithComments.mockResolvedValue(undefined);
    await user.click(within(notice).getByText("Retry"));
    await waitFor(() => expect(mockSubmitWithComments).toHaveBeenCalledTimes(2));
  });

  it("blocks the send while a note no longer matches a line", async () => {
    const user = userEvent.setup();
    const { rerenderWith } = renderDetail();
    await openCodeTab(user);
    await addNote(user, "RIGHT:12", "About to be rewritten.");

    mockGetPrReviewDiff.mockResolvedValue(DIFF_AFTER);
    rerenderWith({ pr: makePr({ head_ref_oid: "head-two" }) });
    await screen.findByTestId("unanchored-notes");

    await user.click(screen.getByTestId("open-submit-sheet"));
    expect(screen.getByTestId("submit-blocked-reason")).toHaveTextContent(
      "no longer match a line",
    );
    expect(screen.queryByTestId("submit-review-confirm")).toBeNull();
    expect(screen.getByTestId("submit-reanchor")).toBeInTheDocument();
    expect(mockSubmitWithComments).not.toHaveBeenCalled();
  });
});

describe("after a force-push", () => {
  async function forcePushWithNotes() {
    const user = userEvent.setup();
    const { rerenderWith } = renderDetail();
    await openCodeTab(user);
    await addNote(user, "RIGHT:11", "This one survives.");
    await addNote(user, "RIGHT:12", "This one does not.");
    mockGetPrReviewDiff.mockResolvedValue(DIFF_AFTER);
    rerenderWith({ pr: makePr({ head_ref_oid: "head-two" }) });
    return user;
  }

  it("moves what it can, labels what it can't, and says so in the notice", async () => {
    await forcePushWithNotes();

    const notice = await screen.findByTestId("drift-notice");
    expect(notice).toHaveAttribute("data-drift-kind", "force-pushed");
    expect(notice).toHaveTextContent("Force-pushed");
    expect(notice).toHaveTextContent("1 of your 2 notes no longer matches a line");
    expect(within(notice).getByText("Show on old diff")).toBeInTheDocument();
    expect(within(notice).getByText("Re-anchor")).toBeInTheDocument();

    await waitFor(() =>
      expect(screen.getByTestId("unanchored-notes")).toHaveTextContent(
        "1 note no longer matches a line",
      ),
    );
    expect(screen.getByTestId("unanchored-notes")).toHaveTextContent("This one does not.");

    const moved = screen.getByTestId("note-moved-badge");
    expect(moved).toHaveTextContent("moved 11 → 13");
    expect(screen.getByTestId("draft-footer")).toHaveTextContent("2 pending");
    expect(screen.getByTestId("draft-footer")).toHaveTextContent("1 unanchored");
  });

  it("re-pins a lost note onto a line you pick, and the notice stands down", async () => {
    const user = await forcePushWithNotes();
    await screen.findByTestId("unanchored-notes");
    expect(await screen.findByTestId("drift-notice")).toBeInTheDocument();

    await user.click(screen.getByTestId("repin-note"));
    expect(screen.getByTestId("repin-banner")).toHaveTextContent("Click the line this note");

    await user.click(gutter("RIGHT:14"));
    await waitFor(() => expect(screen.queryByTestId("unanchored-notes")).toBeNull());
    await waitFor(() => expect(screen.queryByTestId("drift-notice")).toBeNull());

    await user.click(screen.getByTestId("open-submit-sheet"));
    expect(screen.queryByTestId("submit-blocked-reason")).toBeNull();
    await user.type(screen.getByTestId("submit-sheet-body"), "Summary.");
    await user.click(screen.getByTestId("submit-review-confirm"));
    await waitFor(() => expect(mockSubmitWithComments).toHaveBeenCalled());
    const [, , , , comments, commitId] = mockSubmitWithComments.mock.calls[0];
    expect(commitId).toBe("head-two");
    expect(comments.map((c: { line: number }) => c.line).sort()).toEqual([13, 14]);
  });

  it("does not dismiss another PR's force-push notice on the way past", async () => {
    const user = userEvent.setup();

    const { rerenderWith } = renderDetail({
      pr: makePr({ number: 285, head_ref_oid: "285-head-one" }),
    });

    rerenderWith({ pr: makePr() });
    await openCodeTab(user);
    await addNote(user, "RIGHT:11", "This one survives.");
    await addNote(user, "RIGHT:12", "This one does not.");
    mockGetPrReviewDiff.mockResolvedValue(DIFF_AFTER);
    rerenderWith({ pr: makePr({ head_ref_oid: "head-two" }) });
    await screen.findByTestId("unanchored-notes");

    rerenderWith({ pr: makePr({ number: 285, head_ref_oid: "285-head-two" }) });

    const notice = await screen.findByTestId("drift-notice");
    expect(notice).toHaveAttribute("data-drift-kind", "force-pushed");
  });

  it("lets a failed submit through instead of hiding it behind the force-push", async () => {
    const user = await forcePushWithNotes();
    await screen.findByTestId("unanchored-notes");

    await user.click(screen.getByTestId("repin-note"));
    await user.click(gutter("RIGHT:14"));
    await waitFor(() => expect(screen.queryByTestId("unanchored-notes")).toBeNull());

    mockSubmitWithComments.mockRejectedValue("host unreachable");
    await user.click(screen.getByTestId("open-submit-sheet"));
    await user.type(screen.getByTestId("submit-sheet-body"), "Summary.");
    await user.click(screen.getByTestId("submit-review-confirm"));

    const notice = await screen.findByTestId("drift-notice");
    expect(notice).toHaveAttribute("data-drift-kind", "submit-failed");
    expect(within(notice).getByText("Retry")).toBeInTheDocument();
  });

  it("shows the diff the notes were written against, read-only", async () => {
    const user = await forcePushWithNotes();
    const notice = await screen.findByTestId("drift-notice");
    await user.click(within(notice).getByText("Show on old diff"));

    const banner = await screen.findByTestId("old-diff-banner");
    expect(banner).toHaveTextContent("as it was when you wrote these notes");
    expect(document.querySelector("[data-diff-line]")).toBeNull();
  });
});

describe("existing threads in the diff", () => {
  function codeThread(over: Partial<PrReviewThread> & { body?: string }): PrReviewThread {
    const { body = "Why three?", ...rest } = over;
    return {
      id: "T1",
      is_resolved: false,
      is_outdated: false,
      is_resolvable: true,
      path: "src/a.ts",
      line: 11,
      side: "RIGHT",
      start_line: null,
      comments: [{ id: "C1", database_id: 1, author: "juliusm", body, created_at: "" }],
      ...rest,
    };
  }

  const threadEl = (id: string) =>
    document.querySelectorAll<HTMLElement>(`[data-testid="code-thread"][data-thread-id="${id}"]`);

  it("hangs each thread once under its line, on its side, and folds resolved ones", async () => {
    const user = userEvent.setup();
    mockGetPrReviewThreads.mockResolvedValue([
      codeThread({ id: "T-right" }),
      codeThread({ id: "T-left", side: "LEFT", body: "Was two on purpose." }),
      codeThread({
        id: "T-done",
        line: 12,
        is_resolved: true,
        body: "Settled.",
      }),
      codeThread({ id: "T-gone", line: null, is_outdated: true }),
    ]);
    renderDetail();
    await openCodeTab(user);

    await waitFor(() => expect(threadEl("T-right")).toHaveLength(1));
    expect(threadEl("T-right")[0]).toHaveTextContent("Why three?");
    expect(threadEl("T-left")).toHaveLength(1);
    expect(threadEl("T-left")[0]).toHaveTextContent("Was two on purpose.");
    expect(threadEl("T-gone")).toHaveLength(0);

    const done = threadEl("T-done")[0];
    expect(done).toHaveAttribute("data-resolved", "true");
    expect(done).toHaveTextContent("Resolved · juliusm · 1 comment");
    expect(done).not.toHaveTextContent("Settled.");
    await user.click(done);
    expect(threadEl("T-done")[0]).toHaveTextContent("Settled.");
  });

  it("applies a suggestion to the checked-out file when its lines still match", async () => {
    const user = userEvent.setup();
    mockGetPrReviewThreads.mockResolvedValue([
      codeThread({
        line: 12,
        start_line: 11,
        body: "Fold these:\n```suggestion\nconst bc = [3, 4];\n```",
      }),
    ]);
    const before = [
      ...Array.from({ length: 9 }, (_, i) => `// ${i + 1}`),
      "const a = 1;",
      "const b = 3;",
      "const c = 4;",
      "const d = 5;",
      "",
    ].join("\n");
    mockReadFile.mockResolvedValue(before);
    renderDetail();
    await openCodeTab(user);

    const apply = await screen.findByTestId("apply-suggestion");
    await user.click(apply);
    await waitFor(() => expect(mockWriteFile).toHaveBeenCalled());
    expect(mockReadFile).toHaveBeenCalledWith("/repo/src/a.ts");
    expect(mockWriteFile).toHaveBeenCalledWith(
      "/repo/src/a.ts",
      before.replace("const b = 3;\nconst c = 4;", "const bc = [3, 4];"),
    );
  });

  it("offers no Apply where the branch is not checked out", async () => {
    const user = userEvent.setup();
    mockGetPrReviewThreads.mockResolvedValue([
      codeThread({ body: "```suggestion\nconst b = 30;\n```" }),
    ]);
    renderDetail({ checkedOutHere: false });
    await openCodeTab(user);
    await screen.findByTestId("comment-suggestion");
    expect(screen.queryByTestId("apply-suggestion")).not.toBeInTheDocument();
  });

  it("jumps to a thread's line from Summary once, not again on a later visit", async () => {
    const user = userEvent.setup();
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    mockGetPrReviewThreads.mockResolvedValue([codeThread({ id: "T-right" })]);
    renderDetail();

    const jumpedTo = () =>
      scroll.mock.contexts.filter(
        (el) => (el as HTMLElement).getAttribute?.("data-diff-row") === "RIGHT:11",
      ).length;

    await user.click(await screen.findByTestId("thread-anchor"));
    await screen.findAllByTestId("code-file");
    await waitFor(() => expect(jumpedTo()).toBe(1));

    await user.click(screen.getByTestId("review-tab-summary"));
    await openCodeTab(user);
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    expect(jumpedTo()).toBe(1);
    scroll.mockRestore();
  });

  it("lets the file a jump opened be collapsed again", async () => {
    const user = userEvent.setup();
    mockGetPrReviewThreads.mockResolvedValue([codeThread({ id: "T-right" })]);
    renderDetail();

    await user.click(await screen.findByTestId("thread-anchor"));
    const chevron = await screen.findByRole("button", { name: "Collapse src/a.ts" });
    await user.click(chevron);
    expect(screen.getByRole("button", { name: "Expand src/a.ts" })).toHaveAttribute(
      "aria-expanded",
      "false",
    );
  });

  it("lands an old-side thread on an unchanged line in unified, and keeps the row's tint", async () => {
    const user = userEvent.setup();
    const scroll = vi.spyOn(Element.prototype, "scrollIntoView");
    const animate = vi.fn();
    const proto = HTMLElement.prototype as { animate?: unknown };
    const hadAnimate = "animate" in proto;
    const originalAnimate = proto.animate;
    proto.animate = animate;
    mockGetPrReviewThreads.mockResolvedValue([codeThread({ side: "LEFT", line: 12 })]);
    try {
      renderDetail();
      await user.click(await screen.findByTestId("thread-anchor"));
      await screen.findAllByTestId("code-file");
      await waitFor(() =>
        expect(
          scroll.mock.contexts.some(
            (el) => (el as HTMLElement).getAttribute?.("data-diff-row") === "RIGHT:13",
          ),
        ).toBe(true),
      );
      expect(animate).toHaveBeenCalledTimes(1);
      expect(
        (animate.mock.contexts[0] as HTMLElement).getAttribute("data-diff-row"),
      ).toBe("RIGHT:13");
      const keyframes = animate.mock.calls[0][0] as Keyframe[];
      expect(keyframes.every((k) => k.boxShadow && !("backgroundColor" in k))).toBe(true);
    } finally {
      if (hadAnimate) proto.animate = originalAnimate;
      else delete proto.animate;
      scroll.mockRestore();
    }
  });

  it("offers no Reply toggle on a lone comment that cannot be answered", async () => {
    const user = userEvent.setup();
    mockGetPrReviewThreads.mockResolvedValue([codeThread({ id: "T-right" })]);
    renderDetail({ operations: { ...ALL_OPERATIONS, thread_reply: false } });
    await openCodeTab(user);
    await waitFor(() => expect(threadEl("T-right")).toHaveLength(1));
    expect(screen.queryByTestId("code-thread-toggle-T-right")).not.toBeInTheDocument();
  });

  it("still says Applied after the thread is unfolded", async () => {
    const user = userEvent.setup();
    mockGetPrReviewThreads.mockResolvedValue([
      codeThread({ id: "T-right", body: "```suggestion\nconst b = 30;\n```" }),
    ]);
    mockReadFile.mockResolvedValue(
      [...Array.from({ length: 10 }, (_, i) => `// ${i + 1}`), "const b = 3;", ""].join("\n"),
    );
    renderDetail();
    await openCodeTab(user);

    await user.click(await screen.findByTestId("apply-suggestion"));
    await waitFor(() =>
      expect(screen.getByTestId("apply-suggestion")).toHaveTextContent("Applied"),
    );
    await user.click(screen.getByTestId("code-thread-toggle-T-right"));
    const again = screen.getByTestId("apply-suggestion");
    expect(again).toHaveTextContent("Applied");
    expect(again).toBeDisabled();
    expect(mockWriteFile).toHaveBeenCalledTimes(1);
  });
});

describe("a viewed file", () => {
  it("reopens from its chevron without losing the Viewed mark", async () => {
    const user = userEvent.setup();
    renderDetail();
    await openCodeTab(user);
    const file = screen.getAllByTestId("code-file")[0];
    await user.click(within(file).getByTestId("viewed-toggle"));
    await waitFor(() =>
      expect(file.querySelectorAll("[data-diff-line]")).toHaveLength(0),
    );
    expect(screen.getByTestId("viewed-count")).toHaveTextContent("1 of 3 viewed");
    expect(screen.getByRole("progressbar", { name: "Files viewed" })).toHaveAttribute(
      "aria-valuenow",
      "1",
    );

    await user.click(within(file).getByRole("button", { expanded: false }));
    expect(file.querySelectorAll("[data-diff-line]").length).toBeGreaterThan(0);
    expect(file).toHaveAttribute("data-viewed", "true");

    await user.click(within(file).getByTestId("viewed-toggle"));
    await user.click(within(file).getByTestId("viewed-toggle"));
    await waitFor(() =>
      expect(file.querySelectorAll("[data-diff-line]")).toHaveLength(0),
    );
  });
});
