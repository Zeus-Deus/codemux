/// <reference types="@testing-library/jest-dom/vitest" />
import { describe, it, expect, vi, beforeEach } from "vitest";
import { render, fireEvent, within, act } from "@testing-library/react";
import { IssuePickerPanel } from "./issue-picker";
import type { GitHubIssue } from "@/tauri/types";

const mockListGithubIssues = vi.fn();
vi.mock("@/tauri/commands", () => ({
  listGithubIssues: (...args: unknown[]) => mockListGithubIssues(...args),
  listGithubIssuesByPath: (...args: unknown[]) => mockListGithubIssues(...args),
}));

const flush = () => act(() => new Promise((r) => setTimeout(r, 10)));

const SAMPLE_ISSUES: GitHubIssue[] = [
  { number: 92, title: "Backend endpoints voor prospectielijst", state: "Open", labels: ["enhancement"], assignees: ["zeus"], url: "https://github.com/u/r/issues/92", body: null, comments: [], totalComments: 0, updatedAt: null },
  { number: 85, title: "Fix login page redirect", state: "Open", labels: ["bug"], assignees: [], url: "https://github.com/u/r/issues/85", body: null, comments: [], totalComments: 0, updatedAt: null },
  { number: 70, title: "Add dark mode toggle", state: "Closed", labels: [], assignees: [], url: "https://github.com/u/r/issues/70", body: null, comments: [], totalComments: 0, updatedAt: null },
];

function renderPanel(overrides: Partial<React.ComponentProps<typeof IssuePickerPanel>> = {}) {
  const props = {
    workspaceId: "ws-1",
    open: true,
    onSelect: vi.fn(),
    onClose: vi.fn(),
    ...overrides,
  };
  const result = render(<IssuePickerPanel {...props} />);
  const view = within(result.container);
  return { ...result, props, view };
}

describe("IssuePickerPanel", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    mockListGithubIssues.mockResolvedValue(SAMPLE_ISSUES);
  });

  it("shows the header, search input and skeleton rows before data arrives (no freeze)", () => {
    mockListGithubIssues.mockReturnValue(new Promise(() => {}));
    const { container, view } = renderPanel();
    expect(view.getByText("Open Issues")).toBeInTheDocument();
    expect(view.getByPlaceholderText("Search issues...")).toBeInTheDocument();
    // Skeleton rows pulse (gated on motion-safe)
    expect(container.querySelectorAll('[class*="animate-pulse"]').length).toBeGreaterThan(0);
  });

  it("renders the loaded issues and filters them client-side by text or #number", async () => {
    const { view } = renderPanel();
    await flush();
    expect(view.getByText("Backend endpoints voor prospectielijst")).toBeInTheDocument();
    expect(view.getByText("Fix login page redirect")).toBeInTheDocument();
    expect(view.getByText("Add dark mode toggle")).toBeInTheDocument();

    const search = view.getByPlaceholderText("Search issues...");
    for (const query of ["login", "#85"]) {
      fireEvent.change(search, { target: { value: query } });
      expect(view.getByText("Fix login page redirect")).toBeInTheDocument();
      expect(view.queryByText("Backend endpoints voor prospectielijst")).not.toBeInTheDocument();
    }

    fireEvent.change(search, { target: { value: "zzz-no-match-zzz" } });
    expect(view.getByText("No issues found")).toBeInTheDocument();
  });

  it("shows empty state for no open issues", async () => {
    mockListGithubIssues.mockResolvedValue([]);
    const { view } = renderPanel();
    await flush();
    expect(view.getByText("No open issues")).toBeInTheDocument();
  });

  it("calls server search after debounce when no local matches", async () => {
    const { view } = renderPanel();
    await flush();

    mockListGithubIssues.mockResolvedValueOnce([
      { number: 104, title: "Server result", state: "Closed", labels: [], assignees: [], url: "", body: null },
    ]);

    fireEvent.change(view.getByPlaceholderText("Search issues..."), {
      target: { value: "#104" },
    });

    await act(() => new Promise((r) => setTimeout(r, 350)));

    expect(mockListGithubIssues).toHaveBeenCalledWith("ws-1", "104");
  });

  it("calls onSelect and onClose when issue row clicked", async () => {
    const { props, view } = renderPanel();
    await flush();

    fireEvent.click(view.getAllByRole("option")[0]);

    expect(props.onSelect).toHaveBeenCalledWith(SAMPLE_ISSUES[0]);
    expect(props.onClose).toHaveBeenCalled();
  });

  it("keyboard: arrow down moves focus, Enter selects", async () => {
    const { props, view } = renderPanel();
    await flush();

    const panel = view.getByTestId("issue-picker-panel");
    fireEvent.keyDown(panel, { key: "ArrowDown" });
    fireEvent.keyDown(panel, { key: "Enter" });

    expect(props.onSelect).toHaveBeenCalledWith(SAMPLE_ISSUES[1]);
  });

  it("keyboard: Escape calls onClose", async () => {
    const { props, view } = renderPanel();
    await flush();

    fireEvent.keyDown(view.getByTestId("issue-picker-panel"), { key: "Escape" });

    expect(props.onClose).toHaveBeenCalled();
  });

  it("shows error state when gh auth fails", async () => {
    mockListGithubIssues.mockRejectedValue("gh CLI is not authenticated. Run: gh auth login");
    const { view } = renderPanel();
    await flush();
    expect(view.getByText("Connect GitHub to link issues")).toBeInTheDocument();
  });
});
