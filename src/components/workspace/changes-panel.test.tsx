/// <reference types="@testing-library/jest-dom/vitest" />
import { act, cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const mockGetGitStatus = vi.fn();
const mockStage = vi.fn();
const mockUnstage = vi.fn();
const mockDiscard = vi.fn();

vi.mock("@/tauri/commands", () => ({
  getGitStatus: (...a: unknown[]) => mockGetGitStatus(...a),
  getGitBranchInfo: vi.fn().mockResolvedValue(null),
  getMergeState: vi.fn().mockResolvedValue(null),
  checkClaudeAvailable: vi.fn().mockResolvedValue(false),
  gitStageFiles: (...a: unknown[]) => mockStage(...a),
  gitUnstageFiles: (...a: unknown[]) => mockUnstage(...a),
  gitDiscardFile: (...a: unknown[]) => mockDiscard(...a),
}));

vi.mock("@/lib/toast", () => ({
  toast: { info: vi.fn(), success: vi.fn(), warning: vi.fn(), error: vi.fn() },
}));

import { ChangesPanel, SmartCommitButton } from "./changes-panel";
import { TooltipProvider } from "@/components/ui/tooltip";
import type { GitFileStatus, WorkspaceSnapshot } from "@/tauri/types";

const WORKSPACE = {
  workspace_id: "ws-1",
  cwd: "/repo",
  worktree_path: null,
  project_root: "/repo",
  is_git: true,
  tabs: [],
} as unknown as WorkspaceSnapshot;

function file(path: string, staged: boolean): GitFileStatus {
  return {
    path,
    status: "modified",
    is_staged: staged,
    is_unstaged: !staged,
    additions: 1,
    deletions: 0,
    conflict_type: null,
  };
}

const FILES = [
  file("src/staged.ts", true),
  file("src/one.ts", false),
  file("src/two.ts", false),
];

function renderPanel(onOpenDiff = vi.fn(), returnFocusPath: string | null = null) {
  const client = new QueryClient();
  render(
    <QueryClientProvider client={client}>
      <TooltipProvider>
        <ChangesPanel
          workspace={WORKSPACE}
          onOpenDiff={onOpenDiff}
          returnFocusPath={returnFocusPath}
        />
      </TooltipProvider>
    </QueryClientProvider>,
  );
  return onOpenDiff;
}

const rows = () =>
  Array.from(document.querySelectorAll<HTMLElement>("[data-file-row]"));

beforeEach(() => {
  mockGetGitStatus.mockReset().mockResolvedValue(FILES);
  mockStage.mockReset().mockResolvedValue(undefined);
  mockUnstage.mockReset().mockResolvedValue(undefined);
  mockDiscard.mockReset().mockResolvedValue(undefined);
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it("keeps stage and manual commit available on paired clients without offering destructive desktop commands", async () => {
  vi.stubGlobal("__CODEMUX_REMOTE__", true);
  renderPanel();
  await waitFor(() => expect(rows()).toHaveLength(3));
  expect(screen.queryByLabelText("Discard changes")).toBeNull();
  fireEvent.keyDown(rows()[1], { key: "Delete" });
  fireEvent.keyDown(rows()[1], { key: "Delete" });
  expect(mockDiscard).not.toHaveBeenCalled();
  await userEvent.click(screen.getByRole("button", { name: "More actions" }));
  expect(screen.getByRole("menuitem", { name: "Commit" })).toBeVisible();
  expect(screen.queryByText(/Stash changes|Amend last commit|Undo last commit/)).toBeNull();
  await userEvent.click(screen.getByRole("menuitem", { name: "Commit" }));
  expect(await screen.findByRole("textbox")).toBeVisible();
});

describe("before the first status read", () => {
  it("shows it is loading instead of claiming a clean tree", async () => {
    let resolve: (files: GitFileStatus[]) => void = () => {};
    mockGetGitStatus.mockReturnValue(new Promise((r) => (resolve = r)));
    renderPanel();

    expect(screen.getByTestId("changes-loading")).toBeInTheDocument();
    expect(screen.queryByText("Working tree clean")).toBeNull();
    expect(screen.getByRole("button", { name: /Checking changes/ })).toBeDisabled();

    await act(async () => resolve([]));
    expect(await screen.findByText("Working tree clean")).toBeInTheDocument();
    expect(screen.queryByTestId("changes-loading")).toBeNull();
  });
});

describe("while the window is hidden", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.useRealTimers();
  });

  it("stops asking git for status and catches up when shown again", async () => {
    vi.useFakeTimers();
    let visibility: DocumentVisibilityState = "visible";
    vi.spyOn(document, "visibilityState", "get").mockImplementation(() => visibility);
    renderPanel();
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(mockGetGitStatus).toHaveBeenCalledTimes(2);

    visibility = "hidden";
    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(mockGetGitStatus).toHaveBeenCalledTimes(2);

    visibility = "visible";
    await act(async () => {
      document.dispatchEvent(new Event("visibilitychange"));
    });
    expect(mockGetGitStatus).toHaveBeenCalledTimes(3);
  });
});

describe("file rows from the keyboard", () => {
  it("moves between rows with the arrow keys and opens one with Enter", async () => {
    const onOpenDiff = renderPanel();
    await waitFor(() => expect(rows()).toHaveLength(3));
    rows()[0].focus();

    fireEvent.keyDown(rows()[0], { key: "ArrowDown" });
    expect(rows()[1]).toHaveFocus();
    fireEvent.keyDown(rows()[1], { key: "ArrowUp" });
    expect(rows()[0]).toHaveFocus();

    fireEvent.keyDown(rows()[0], { key: "Enter" });
    expect(onOpenDiff).toHaveBeenCalledWith("src/staged.ts", true);
  });

  it.each([
    ["S", { key: "s" }],
    ["Shift+S or Caps Lock", { key: "S", shiftKey: true }],
  ])("stages with %s and hands focus to the next file", async (_label, key) => {
    renderPanel();
    await waitFor(() => expect(rows()).toHaveLength(3));
    const [, one, two] = rows();
    one.focus();

    fireEvent.keyDown(one, key);
    expect(mockStage).toHaveBeenCalledWith("/repo", ["src/one.ts"]);
    expect(two).toHaveFocus();
  });

  it("gives focus back to the row a diff was opened from", async () => {
    renderPanel(vi.fn(), "src/two.ts");
    await waitFor(() => expect(rows()).toHaveLength(3));
    await waitFor(() => expect(rows()[2]).toHaveFocus());
  });

  it("does not take focus from something the user picked", async () => {
    const elsewhere = document.createElement("button");
    document.body.appendChild(elsewhere);
    elsewhere.focus();
    renderPanel(vi.fn(), "src/two.ts");
    await waitFor(() => expect(rows()).toHaveLength(3));
    expect(elsewhere).toHaveFocus();
    elsewhere.remove();
  });

  it("discards only on a second Delete", async () => {
    renderPanel();
    await waitFor(() => expect(rows()).toHaveLength(3));
    const one = rows()[1];
    one.focus();

    fireEvent.keyDown(one, { key: "Delete" });
    expect(mockDiscard).not.toHaveBeenCalled();
    expect(one).toHaveAttribute("data-confirm-discard", "true");

    fireEvent.keyDown(one, { key: "Delete" });
    await waitFor(() => expect(mockDiscard).toHaveBeenCalledWith("/repo", "src/one.ts"));
  });

  it("leaves Enter on a row's own buttons to those buttons", async () => {
    const onOpenDiff = renderPanel();
    await waitFor(() => expect(rows()).toHaveLength(3));
    const stage = rows()[1].querySelector<HTMLElement>("[aria-label='Stage']")!;

    fireEvent.keyDown(stage, { key: "Enter" });
    expect(onOpenDiff).not.toHaveBeenCalled();
  });
});

describe("section actions", () => {
  it("stages every changed file, and unstages every staged one", async () => {
    renderPanel();
    await waitFor(() => expect(rows()).toHaveLength(3));

    fireEvent.click(screen.getByRole("button", { name: "Stage all" }));
    await waitFor(() =>
      expect(mockStage).toHaveBeenCalledWith("/repo", ["src/one.ts", "src/two.ts"]),
    );

    fireEvent.click(screen.getByRole("button", { name: "Unstage all" }));
    await waitFor(() => expect(mockUnstage).toHaveBeenCalledWith("/repo", ["src/staged.ts"]));
  });
});

function renderButton(over: Partial<ComponentProps<typeof SmartCommitButton>> = {}) {
  const props: ComponentProps<typeof SmartCommitButton> = {
    loading: false,
    hasChanges: false,
    staged: 0,
    isGenerating: false,
    isMerging: false,
    busy: null,
    justDone: null,
    onCommit: vi.fn(),
    onCommitAndPush: vi.fn(),
    onAmend: vi.fn(),
    onUndoLastCommit: vi.fn(),
    onStashPush: vi.fn(),
    onStashPop: vi.fn(),
    onPush: vi.fn(),
    onPull: vi.fn(),
    onSync: vi.fn(),
    onFetch: vi.fn(),
    ahead: 2,
    behind: 0,
    ...over,
  };
  return render(<SmartCommitButton {...props} />);
}

describe("SmartCommitButton", () => {
  it("says Push when ahead and idle", () => {
    renderButton();
    expect(screen.getByRole("button", { name: "Push 2" })).toBeEnabled();
  });

  it.each([
    ["push", "Pushing…"],
    ["pull", "Pulling…"],
    ["stash-pop", "Popping…"],
  ] as const)("says what is running while %s is in flight", (busy, label) => {
    renderButton({ busy });
    const button = screen.getByRole("button", { name: label });
    expect(button).toBeDisabled();
    expect(button).toHaveAttribute("aria-busy", "true");
  });

  it("confirms a finished push on the button", () => {
    renderButton({ justDone: "push", ahead: 0 });
    expect(screen.getByRole("button", { name: "Pushed" })).toBeInTheDocument();
  });

  it("says Amend with all changes when nothing is staged", async () => {
    const user = userEvent.setup();
    renderButton({ hasChanges: true, staged: 0 });
    await user.click(screen.getByRole("button", { name: "More actions" }));
    expect(await screen.findByText("Amend with all changes")).toBeInTheDocument();
  });
});

describe("ChangesPanel inline diff", () => {
  function renderWithDiff(
    selectedFile: { path: string; staged: boolean },
    sectionFilter: "all" | "staged" | "unstaged" | "conflicts" = "all",
  ) {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <TooltipProvider>
          <ChangesPanel
            workspace={WORKSPACE}
            onOpenDiff={vi.fn()}
            sectionFilter={sectionFilter}
            selectedFile={selectedFile}
            renderInlineDiff={() => <div data-testid="inline-diff-body" />}
          />
        </TooltipProvider>
      </QueryClientProvider>,
    );
  }

  it("shows the diff while the selected row is in the list", async () => {
    renderWithDiff({ path: "src/one.ts", staged: false });
    expect(await screen.findByTestId("changes-inline-diff")).toBeInTheDocument();
  });

  it("closes the diff once the selected file has moved to the other section", async () => {
    renderWithDiff({ path: "src/staged.ts", staged: false });
    await screen.findByText("one.ts");
    expect(screen.queryByTestId("changes-inline-diff")).toBeNull();
  });

  it("closes the diff when the section filter hides the selected row", async () => {
    renderWithDiff({ path: "src/one.ts", staged: false }, "staged");
    await screen.findByText("staged.ts");
    expect(screen.queryByTestId("changes-inline-diff")).toBeNull();
  });

  it("gives the file list the whole height when no diff is open", async () => {
    renderPanel();
    await screen.findByText("one.ts");
    const list = document.querySelector("[data-changes-list]")!.parentElement!;
    expect(list.className).toMatch(/(^|\s)flex-1(\s|$)/);
    const competing = Array.from(list.parentElement!.children).filter(
      (el) => el !== list && /(^|\s)flex-1(\s|$)/.test(el.className),
    );
    expect(competing).toHaveLength(0);
  });
});
