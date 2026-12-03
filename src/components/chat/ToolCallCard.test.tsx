/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, it, expect, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

const { openChat } = vi.hoisted(() => ({ openChat: vi.fn() }));
vi.mock("./delegation-actions", () => ({ openDelegatedChat: openChat }));

vi.mock("@/lib/toast", () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
    warning: vi.fn(),
    info: vi.fn(),
  },
}));

afterEach(() => cleanup());

import type {
  PermissionRequestItem,
  ToolCallItem,
} from "@/lib/agent-chat/types";
import { toast } from "@/lib/toast";

import { ChatProviderContext } from "./chat-provider-context";
import { ToolCallCard } from "./ToolCallCard";

function makeTool(overrides: Partial<ToolCallItem> = {}): ToolCallItem {
  return {
    kind: "tool_call",
    id: "tool-1",
    seq: 0,
    tool_use_id: "tu-1",
    tool_name: "Bash",
    input: { command: "ls -la" },
    status: "running",
    result_content: null,
    approval_request_id: null,
    ...overrides,
  };
}

function makePendingApproval(
  overrides: Partial<PermissionRequestItem> = {},
): PermissionRequestItem {
  return {
    kind: "permission_request",
    id: "req-1",
    seq: 1,
    request_id: "req-1",
    turn_id: "turn-1",
    request_kind: "command",
    payload: { tool_name: "Bash", tool_input: { command: "ls -la" } },
    tool_use_id: "tu-1",
    resolution: { state: "pending" },
    ...overrides,
  };
}

/** The `data-state` each Collapse held before it changed while `run` ran. A
 *  body mounted already open never changes, so it records nothing. */
function revealStatesBefore(run: () => void): (string | null)[] {
  const observer = new MutationObserver(() => {});
  observer.observe(document.body, {
    subtree: true,
    attributeFilter: ["data-state"],
    attributeOldValue: true,
  });
  run();
  const records = observer.takeRecords();
  observer.disconnect();
  return records.map((record) => record.oldValue);
}

describe("ToolCallCard", () => {
  beforeEach(() => {
    vi.mocked(toast.success).mockReset();
  });

  it("eases the body in only when the user expands it", () => {
    render(
      <ToolCallCard
        item={makeTool({ status: "done", result_content: "total 0" })}
        approval={null}
        onDecide={() => {}}
      />,
    );
    const toggle = screen.getByRole("button", { expanded: false });
    // Collapse commits a freshly opened body collapsed, then flips it open,
    // so the height eases in instead of landing in one frame.
    expect(revealStatesBefore(() => fireEvent.click(toggle))).toEqual(["closed"]);
    const body = document.getElementById(toggle.getAttribute("aria-controls") ?? "");
    expect(body).toHaveAttribute("data-state", "open");
    expect(body).toHaveClass("duration-150");
  });

  it("does not replay the ease on a card that mounts expanded", () => {
    const states = revealStatesBefore(() =>
      render(
        <ToolCallCard
          item={makeTool({
            status: "error",
            result_content: "boom",
          })}
          approval={null}
          onDecide={() => {}}
        />,
      ),
    );
    // Mounted open: no collapsed frame for the height to ease out of.
    expect(states).toEqual([]);
    const toggle = screen.getByRole("button", { expanded: true });
    expect(
      document.getElementById(toggle.getAttribute("aria-controls") ?? ""),
    ).toHaveAttribute("data-state", "open");
  });

  it("pending_approval state renders the approval controls and input preview", () => {
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={onDecide}
      />,
    );
    expect(screen.getByText("Allow")).toBeInTheDocument();
    // The persistent variants live behind the "Allow always" dropdown
    // trigger since Stage 5 — the flat session-only button is gone.
    expect(screen.getByText("Allow always")).toBeInTheDocument();
    expect(screen.getByText("Deny")).toBeInTheDocument();
  });

  it("flat 'Allow' dispatches a one-shot allow with NO updated_permissions", () => {
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={onDecide}
      />,
    );
    fireEvent.click(screen.getByText("Allow"));
    // Stage 5 contract: one-shot allows omit the field entirely so the
    // SDK doesn't persist any rule.
    expect(onDecide).toHaveBeenCalledWith({ decision: "allow" });
    const payload = onDecide.mock.calls[0][0];
    expect(payload).not.toHaveProperty("updated_permissions");
    expect(toast.success).not.toHaveBeenCalled();
  });

  it("'Allow always' names each rule exactly, the scoped rule before the any-input one", async () => {
    const user = userEvent.setup();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={vi.fn()}
      />,
    );
    await user.click(screen.getByText("Allow always"));
    const groups = await screen.findAllByRole("group");
    expect(groups.map((g) => g.getAttribute("aria-label"))).toEqual([
      "Bash(ls:*)",
      "Bash",
    ]);
    expect(within(groups[1]).getByText("any command")).toBeInTheDocument();
    for (const group of groups) {
      expect(
        within(group)
          .getAllByRole("menuitem")
          .map((item) => item.textContent),
      ).toEqual([
        "For this sessionnot saved",
        "For this project.claude/settings.local.json",
        "For all projects~/.claude/settings.json",
      ]);
    }
  });

  it("the scoped rule's 'For this project' writes that rule to localSettings", async () => {
    const user = userEvent.setup();
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={onDecide}
      />,
    );
    await user.click(screen.getByText("Allow always"));
    const [scoped] = await screen.findAllByRole("group");
    await user.click(
      within(scoped).getByRole("menuitem", { name: /For this project/ }),
    );
    expect(onDecide).toHaveBeenCalledWith({
      decision: "allow",
      updated_permissions: [
        {
          type: "addRules",
          rules: [{ toolName: "Bash", ruleContent: "ls:*" }],
          behavior: "allow",
          destination: "localSettings",
        },
      ],
    });
    expect(toast.success).toHaveBeenCalledWith(
      "Allowing Bash(ls:*) for this project",
      { description: "Rule saved to .claude/settings.local.json" },
    );
  });

  it("'For this session' keeps the rule in the session only", async () => {
    const user = userEvent.setup();
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={onDecide}
      />,
    );
    await user.click(screen.getByText("Allow always"));
    const [scoped] = await screen.findAllByRole("group");
    await user.click(
      within(scoped).getByRole("menuitem", { name: /For this session/ }),
    );
    expect(onDecide).toHaveBeenCalledWith({
      decision: "allow",
      updated_permissions: [
        {
          type: "addRules",
          rules: [{ toolName: "Bash", ruleContent: "ls:*" }],
          behavior: "allow",
          destination: "session",
        },
      ],
    });
  });

  it("a tool with no narrower rule offers only the any-input rule, saved to userSettings", async () => {
    const user = userEvent.setup();
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({
          approval_request_id: "req-1",
          tool_name: "Glob",
          input: { pattern: "**/*.ts" },
        })}
        approval={makePendingApproval({
          payload: { tool_name: "Glob", tool_input: { pattern: "**/*.ts" } },
        })}
        onDecide={onDecide}
      />,
    );
    await user.click(screen.getByText("Allow always"));
    const groups = await screen.findAllByRole("group");
    expect(groups).toHaveLength(1);
    await user.click(
      within(groups[0]).getByRole("menuitem", { name: /For all projects/ }),
    );
    expect(onDecide).toHaveBeenCalledWith({
      decision: "allow",
      updated_permissions: [
        {
          type: "addRules",
          rules: [{ toolName: "Glob" }],
          behavior: "allow",
          destination: "userSettings",
        },
      ],
    });
    expect(toast.success).toHaveBeenCalledWith(
      "Allowing Glob for all projects",
      { description: "Rule saved to ~/.claude/settings.json" },
    );
  });

  it("a pending card stands out from finished cards", () => {
    const { container } = render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={vi.fn()}
      />,
    );
    const card = container.firstElementChild as HTMLElement;
    expect(card).toHaveAttribute("data-approval-pending", "true");
    // It reads as a question to the person: a named region whose title
    // carries the needs-you symbol, not a finished activity line.
    expect(card).toBe(screen.getByRole("region", { name: "Approval request from the agent" }));
    expect(within(card).getByRole("img", { name: "Needs you" })).toBeInTheDocument();
    expect(card.querySelector("[data-tool-call-line]")).toBeNull();
  });

  it("focuses Allow when nothing else has focus, once per request", () => {
    const first = render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-focus" })}
        approval={makePendingApproval({ request_id: "req-focus" })}
        onDecide={vi.fn()}
      />,
    );
    expect(document.activeElement).toBe(screen.getByText("Allow"));
    first.unmount();
    // A virtualized remount of the same request leaves focus alone.
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-focus" })}
        approval={makePendingApproval({ request_id: "req-focus" })}
        onDecide={vi.fn()}
      />,
    );
    expect(document.activeElement).toBe(document.body);
  });

  it("never takes focus from a focused composer", () => {
    const composer = document.createElement("textarea");
    document.body.appendChild(composer);
    composer.focus();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-typing" })}
        approval={makePendingApproval({ request_id: "req-typing" })}
        onDecide={vi.fn()}
      />,
    );
    expect(document.activeElement).toBe(composer);
    composer.remove();
  });

  it("A opens the Allow-always menu and D starts a denial", async () => {
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-keys" })}
        approval={makePendingApproval({ request_id: "req-keys" })}
        onDecide={vi.fn()}
      />,
    );
    const allow = screen.getByText("Allow");
    fireEvent.keyDown(allow, { key: "a" });
    expect(await screen.findAllByRole("group")).toHaveLength(2);
    fireEvent.keyDown(document.activeElement ?? allow, { key: "Escape" });
    fireEvent.keyDown(screen.getByText("Allow"), { key: "d" });
    expect(screen.getByPlaceholderText("Reason (optional)")).toHaveFocus();
  });

  it("D typed inside the open Allow-always menu leaves the menu alone", async () => {
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-menu-keys" })}
        approval={makePendingApproval({ request_id: "req-menu-keys" })}
        onDecide={vi.fn()}
      />,
    );
    fireEvent.keyDown(screen.getByText("Allow"), { key: "a" });
    const [group] = await screen.findAllByRole("group");
    fireEvent.keyDown(within(group).getAllByRole("menuitem")[0], { key: "d" });
    expect(screen.queryByPlaceholderText("Reason (optional)")).toBeNull();
    expect(screen.getAllByRole("group")).toHaveLength(2);
  });

  it("offers a session-wide allow, not Claude settings rules, to other providers", async () => {
    const user = userEvent.setup();
    const onDecide = vi.fn();
    render(
      <ChatProviderContext.Provider value="codex">
        <ToolCallCard
          item={makeTool({ approval_request_id: "req-codex" })}
          approval={makePendingApproval({ request_id: "req-codex" })}
          onDecide={onDecide}
        />
      </ChatProviderContext.Provider>,
    );
    await user.click(screen.getByText("Allow always"));
    const items = await screen.findAllByRole("menuitem");
    expect(items.map((item) => item.textContent)).toEqual(["For this session"]);
    expect(screen.queryByText("Bash(ls:*)")).toBeNull();
    await user.click(items[0]);
    expect(onDecide).toHaveBeenCalledWith({ decision: "allow_for_session" });
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("offers Antigravity only Allow and Deny, never a lasting allow", () => {
    render(
      <ChatProviderContext.Provider value="antigravity">
        <ToolCallCard
          item={makeTool({ approval_request_id: "req-agy" })}
          approval={makePendingApproval({ request_id: "req-agy" })}
          onDecide={vi.fn()}
        />
      </ChatProviderContext.Provider>,
    );
    expect(screen.getByRole("button", { name: "Allow" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Deny" })).toBeTruthy();
    expect(screen.queryByText("Allow always")).toBeNull();
    // A has no menu to open, so it neither swallows D nor is advertised.
    expect(screen.getByTestId("approval-key-hints").textContent).not.toContain("always");
    fireEvent.keyDown(screen.getByText("Allow"), { key: "a" });
    fireEvent.keyDown(screen.getByText("Allow"), { key: "d" });
    expect(screen.getByPlaceholderText("Reason (optional)")).toBeTruthy();
  });

  it("shows the commandless Antigravity shell operation from the approval request before allowing it", () => {
    const onDecide = vi.fn();
    render(
      <ChatProviderContext.Provider value="antigravity">
        <ToolCallCard
          item={makeTool({ input: { rawInput: "npm test" }, approval_request_id: "req-agy-input" })}
          approval={makePendingApproval({
            request_id: "req-agy-input",
            payload: { toolCall: { toolCallId: "tu-1", title: "Run the frontend lint check", rawInput: "npm run lint" } },
          })}
          onDecide={onDecide}
        />
      </ChatProviderContext.Provider>,
    );

    expect(screen.getByText("Approval requested: Run the frontend lint check")).toBeInTheDocument();
    expect(screen.getByText("npm run lint")).toBeInTheDocument();
    expect(screen.queryByText(/npm test/)).not.toBeInTheDocument();
    expect(onDecide).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Allow" }));
    expect(onDecide).toHaveBeenCalledExactlyOnceWith({ decision: "allow" });
  });

  it("shows the Antigravity tool title and falls back to original input when the request omits input", () => {
    render(
      <ChatProviderContext.Provider value="antigravity">
        <ToolCallCard
          item={makeTool({ input: { rawInput: "npm test" }, approval_request_id: "req-agy-title" })}
          approval={makePendingApproval({
            request_id: "req-agy-title",
            payload: { toolCall: { toolCallId: "tu-1", title: "Run workspace tests" } },
          })}
          onDecide={vi.fn()}
        />
      </ChatProviderContext.Provider>,
    );

    expect(screen.getByText("Approval requested: Run workspace tests")).toBeInTheDocument();
    expect(screen.getByText(/npm test/)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Allow" })).toBeInTheDocument();
  });

  describe.each([
    { mode: "one-time approval", exactOptions: false, affirmative: "Allow" },
    { mode: "provider-supplied options", exactOptions: true, affirmative: "Allow always" },
  ])("Antigravity shell $mode", ({ exactOptions, affirmative }) => {
    it.each([
      {
        update: "directory-only input",
        rawInput: { cwd: "/workspace/frontend" },
        command: "npm test",
        cwd: "/workspace/frontend",
      },
      {
        update: "an explicit native command",
        rawInput: { CommandLine: "npm run lint" },
        command: "npm run lint",
        cwd: "/workspace/root",
      },
    ])("merges $update into the approval preview", ({ rawInput, command, cwd }) => {
      render(
        <ChatProviderContext.Provider value="antigravity">
          <ToolCallCard
            item={makeTool({ input: { command: "npm test", cwd: "/workspace/root" }, approval_request_id: "req-agy-merge" })}
            approval={makePendingApproval({
              request_id: "req-agy-merge",
              payload: {
                _codemuxExactOptions: exactOptions,
                toolCall: { toolCallId: "tu-1", title: "Run workspace checks", rawInput },
                options: [{ optionId: "allow", name: affirmative, kind: exactOptions ? "allow_always" : "allow_once" }],
              },
            })}
            onDecide={vi.fn()}
          />
        </ChatProviderContext.Provider>,
      );

      expect(screen.getByText((text) => text.includes(command) && text.includes(cwd))).toBeInTheDocument();
      expect(screen.queryByText(command === "npm test" ? /\/workspace\/root/ : /npm test/)).not.toBeInTheDocument();
      expect(screen.getByRole("button", { name: affirmative })).toBeInTheDocument();
    });

    it("shows the recorded operation when a request supplies only a directory", () => {
      render(
        <ChatProviderContext.Provider value="antigravity">
          <ToolCallCard
            item={makeTool({ input: { title: "Check workspace settings" }, approval_request_id: "req-agy-cwd" })}
            approval={makePendingApproval({
              request_id: "req-agy-cwd",
              payload: {
                _codemuxExactOptions: exactOptions,
                toolCall: { toolCallId: "tu-1", rawInput: { cwd: "/workspace/frontend" } },
                options: [{ optionId: "allow", name: affirmative, kind: exactOptions ? "allow_always" : "allow_once" }],
              },
            })}
            onDecide={vi.fn()}
          />
        </ChatProviderContext.Provider>,
      );

      expect(screen.getByText(/Check workspace settings/)).toBeInTheDocument();
      expect(screen.getByText(/\/workspace\/frontend/)).toBeInTheDocument();
      expect(screen.getByRole("button", { name: affirmative })).toBeInTheDocument();
    });
  });

  it("shows the recorded operation and output on expanded shell history without a confirmed command", () => {
    render(
      <ToolCallCard
        item={makeTool({
          input: { rawInput: "npm test", title: "Run the workspace tests" },
          result_content: { text: "Tests passed\n", exitCode: 0 },
          status: "done",
        })}
        approval={null}
        onDecide={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("Run the workspace tests")).toBeInTheDocument();
    expect(screen.getByText("npm test")).toBeInTheDocument();
    expect(screen.getByText("Tests passed")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Copy command" })).not.toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy output" })).toBeInTheDocument();
  });

  it("shows the recorded working directory when a completed shell call is expanded", () => {
    render(
      <ToolCallCard
        item={makeTool({ input: { command: "npm run lint", cwd: "/workspace/frontend" }, status: "done" })}
        approval={null}
        onDecide={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole("button", { expanded: false }));
    expect(screen.getByText("Working directory")).toHaveTextContent("/workspace/frontend");
    expect(screen.getByRole("button", { name: "Copy command" })).toBeInTheDocument();
  });

  it("shows Antigravity's own options when it offers no one-time approval", async () => {
    const user = userEvent.setup();
    const onDecide = vi.fn();
    const payload = {
      _codemuxExactOptions: true,
      toolCall: { toolCallId: "call_2", title: "Fetch a URL" },
      options: [
        { optionId: "always", name: "Allow always", kind: "allow_always" },
        { optionId: "reject", name: "Deny", kind: "reject_once" },
      ],
    };
    render(
      <ChatProviderContext.Provider value="antigravity">
        <ToolCallCard
          item={makeTool({ approval_request_id: "req-lasting" })}
          approval={makePendingApproval({ request_id: "req-lasting", payload })}
          onDecide={onDecide}
        />
      </ChatProviderContext.Provider>,
    );
    expect(screen.queryByRole("button", { name: "Allow" })).toBeNull();
    expect(screen.getByText(/can be saved in the agent’s own settings/)).toBeTruthy();
    await user.click(screen.getByRole("button", { name: "Allow always" }));
    expect(onDecide).toHaveBeenCalledWith({ decision: "provider_option", option_id: "always" });
  });

  it("Deny reveals the reason textarea and Confirm deny ships the reason", () => {
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={onDecide}
      />,
    );
    fireEvent.click(screen.getByText("Deny"));
    const textarea = screen.getByPlaceholderText("Reason (optional)");
    fireEvent.change(textarea, { target: { value: "looks dangerous" } });
    fireEvent.click(screen.getByText("Confirm deny"));
    expect(onDecide).toHaveBeenCalledWith({
      decision: "deny",
      message: "looks dangerous",
    });
  });

  it("responding state renders Submitting decision…", () => {
    const item = makeTool({ approval_request_id: "req-1" });
    const approval = makePendingApproval({
      resolution: { state: "responding", decision: { decision: "allow" } },
    });
    render(<ToolCallCard item={item} approval={approval} onDecide={() => {}} />);
    expect(screen.getByText(/Submitting decision/)).toBeInTheDocument();
  });

  it("denied state renders the denial label and suppresses the body", () => {
    const item = makeTool({
      approval_request_id: "req-1",
      status: "running",
    });
    const approval = makePendingApproval({
      resolution: {
        state: "resolved",
        decision: { decision: "deny", message: "nope" },
      },
    });
    const { container } = render(
      <ToolCallCard item={item} approval={approval} onDecide={() => {}} />,
    );
    expect(screen.getByText(/Denied: nope/)).toBeInTheDocument();
    // No allow/deny buttons when resolved.
    expect(container.textContent).not.toContain("Allow always");
  });

  it("executing state shows the tool call header without an approval footer", () => {
    // bypassPermissions path: no approval ever arrives.
    render(
      <ToolCallCard
        item={makeTool()}
        approval={null}
        onDecide={() => {}}
      />,
    );
    expect(screen.queryByText("Allow")).toBeNull();
    // ToolCallStatus renders "Ran" as the verb for Bash.
    expect(screen.getByText("Ran")).toBeInTheDocument();
  });

  it("success state collapses the body by default; expanding reveals the result", () => {
    const item = makeTool({
      status: "done",
      result_content: "line1\nline2",
    });
    const { container } = render(
      <ToolCallCard item={item} approval={null} onDecide={() => {}} />,
    );
    // Body collapsed by default on success.
    expect(container.textContent).not.toContain("line1");

    // The whole header row is the toggle, named by the command it ran.
    const toggle = screen.getByRole("button", { name: /Ran\s+ls -la/ });
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    // Nothing to point at until the body mounts on first open.
    expect(toggle).not.toHaveAttribute("aria-controls");
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(container.textContent).toContain("line1");
    const body = document.getElementById(
      toggle.getAttribute("aria-controls") ?? "",
    );
    expect(body).toHaveAttribute("data-state", "open");
    expect(body?.className).toContain("motion-reduce:transition-none");

    // Collapsing keeps the body mounted so it can ease shut, but hides it
    // from assistive tech and the tab order.
    fireEvent.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(body).toHaveAttribute("data-state", "closed");
    expect(body).toHaveAttribute("aria-hidden", "true");
    expect(body).toHaveAttribute("inert");
  });

  it("keeps the header a plain row while an approval is pending", () => {
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={() => {}}
      />,
    );
    expect(screen.queryByRole("button", { name: /Ran\s+ls -la/ })).toBeNull();
  });

  it("shows how long a settled call took", () => {
    render(
      <ToolCallCard
        item={makeTool({
          status: "done",
          result_content: "ok",
          started_at: 1_000,
          completed_at: 4_200,
        })}
        approval={null}
        onDecide={() => {}}
      />,
    );
    expect(screen.getByText("3s")).toBeInTheDocument();
  });

  it("ticks elapsed time while a call runs", () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(10_000);
      render(
        <ToolCallCard
          item={makeTool({ started_at: 10_000 })}
          turnLive
          approval={null}
          onDecide={() => {}}
        />,
      );
      const elapsed = screen.getByTestId("step-elapsed");
      expect(elapsed.textContent).toBe("");
      act(() => {
        vi.advanceTimersByTime(65_000);
      });
      expect(elapsed.textContent).toBe("1m 5s");
    } finally {
      vi.useRealTimers();
    }
  });

  it("does not tick a call left running in a settled transcript", () => {
    // Allowed, then the app quit before the call reported back.
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1", started_at: 10_000 })}
        approval={makePendingApproval({
          resolution: { state: "resolved", decision: { decision: "allow" } },
        })}
        onDecide={() => {}}
      />,
    );
    expect(screen.queryByTestId("step-elapsed")).toBeNull();
  });

  it("times an approval-gated call from its approval, not its request", () => {
    // Raised at 1s, allowed at 121s, finished at 126s: the call ran for 5s.
    render(
      <ToolCallCard
        item={makeTool({
          status: "done",
          result_content: "ok",
          approval_request_id: "req-1",
          started_at: 1_000,
          approved_at: 121_000,
          completed_at: 126_000,
        })}
        approval={makePendingApproval({
          resolution: { state: "resolved", decision: { decision: "allow" } },
        })}
        onDecide={() => {}}
      />,
    );
    expect(screen.getByText("5s")).toBeInTheDocument();
    expect(screen.queryByText("2m 5s")).toBeNull();
  });

  it("opens when an image arrives asynchronously and respects a later manual collapse", () => {
    const onDecide = vi.fn();
    const { rerender } = render(
      <ToolCallCard item={makeTool()} approval={null} onDecide={onDecide} />,
    );
    expect(screen.queryByRole("img")).not.toBeInTheDocument();

    const completed = makeTool({
      status: "done",
      result_content: [
        {
          type: "image",
          source: {
            type: "base64",
            media_type: "image/png",
            data: "AAAA",
          },
        },
      ],
    });
    rerender(
      <ToolCallCard item={completed} approval={null} onDecide={onDecide} />,
    );

    expect(screen.getByRole("img")).toHaveAttribute(
      "src",
      "data:image/png;base64,AAAA",
    );
    fireEvent.click(screen.getByRole("button", { expanded: true }));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();

    rerender(
      <ToolCallCard
        item={makeTool({ status: "done", result_content: null })}
        approval={null}
        onDecide={onDecide}
      />,
    );
    rerender(
      <ToolCallCard
        item={{ ...completed }}
        approval={null}
        onDecide={onDecide}
      />,
    );
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("error state auto-expands the body and keeps the target text visible", () => {
    const item = makeTool({
      status: "error",
      result_content: "permission denied",
    });
    render(<ToolCallCard item={item} approval={null} onDecide={() => {}} />);
    // Body visible without user action because error auto-expands.
    expect(screen.getByText(/permission denied/)).toBeInTheDocument();
  });

  it("unknown tool uses the fallback icon and passes through", () => {
    render(
      <ToolCallCard
        item={makeTool({ tool_name: "BrandNewTool" })}
        approval={null}
        onDecide={() => {}}
      />,
    );
    // ToolCallStatus fallback renders "Called <tool_name>".
    expect(screen.getByText(/Called BrandNewTool/)).toBeInTheDocument();
  });

  // ─────────────────────────────────────────────────────────────────
  // Stage 5 hardening — double-submit guard, request_id remount,
  // soft toast wording. Edge cases identified by the Stage 5 review.
  // ─────────────────────────────────────────────────────────────────

  it("rapid double-click on Allow dispatches onDecide exactly once", () => {
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={onDecide}
      />,
    );
    const allow = screen.getByText("Allow");
    // Two clicks fired before React has a chance to re-render with
    // approval.resolution = "responding" — without the in-flight ref
    // the SDK would receive two decisions for the same request_id.
    fireEvent.click(allow);
    fireEvent.click(allow);
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("rapid double-pick on a dropdown item dispatches onDecide exactly once", async () => {
    const user = userEvent.setup();
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={onDecide}
      />,
    );
    await user.click(screen.getByText("Allow always"));
    const [scoped] = await screen.findAllByRole("group");
    const item = within(scoped).getByRole("menuitem", {
      name: /For this project/,
    });
    // Two onSelect-equivalent fires; only the first should reach
    // the SDK. Toast also fires only once.
    fireEvent.click(item);
    fireEvent.click(item);
    expect(onDecide).toHaveBeenCalledTimes(1);
    expect(toast.success).toHaveBeenCalledTimes(1);
  });

  it("rapid double-click on Confirm deny dispatches onDecide exactly once", () => {
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={onDecide}
      />,
    );
    fireEvent.click(screen.getByText("Deny"));
    fireEvent.change(screen.getByPlaceholderText("Reason (optional)"), {
      target: { value: "no" },
    });
    const confirm = screen.getByText("Confirm deny");
    fireEvent.click(confirm);
    fireEvent.click(confirm);
    expect(onDecide).toHaveBeenCalledTimes(1);
  });

  it("changing approval.request_id remounts the footer and clears the deny textarea", () => {
    const onDecide = vi.fn();
    const { rerender } = render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval({ request_id: "req-1" })}
        onDecide={onDecide}
      />,
    );
    // Open deny on approval #1 and type a reason.
    fireEvent.click(screen.getByText("Deny"));
    fireEvent.change(screen.getByPlaceholderText("Reason (optional)"), {
      target: { value: "leftover text from approval 1" },
    });
    // A new approval lands (different request_id) on the same
    // ToolCallCard instance. The footer must remount fresh — the
    // user should not see stale text from a prior denial.
    rerender(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-2" })}
        approval={makePendingApproval({ request_id: "req-2" })}
        onDecide={onDecide}
      />,
    );
    // Back to the action row (Allow + Allow always + Deny), no
    // textarea showing.
    expect(screen.getByText("Allow")).toBeInTheDocument();
    expect(screen.queryByPlaceholderText("Reason (optional)")).toBeNull();
  });

  it("toast does NOT fire for the one-shot 'Allow' (only persistent scopes show toasts)", () => {
    const onDecide = vi.fn();
    render(
      <ToolCallCard
        item={makeTool({ approval_request_id: "req-1" })}
        approval={makePendingApproval()}
        onDecide={onDecide}
      />,
    );
    fireEvent.click(screen.getByText("Allow"));
    expect(toast.success).not.toHaveBeenCalled();
  });
});

it("plugin bridge approval displays and allows the target tool, not the bridge", async () => {
  const user = userEvent.setup();
  const name = "mcp__codemux__fixture__write_scene";
  const onDecide = vi.fn();
  render(
    <ToolCallCard
      item={makeTool({
        tool_name: "mcp__codemux__codemux_call_plugin_tool",
        input: {
          name: "fixture__write_scene",
          arguments: { scene: "Chosen scene" },
        },
        approval_request_id: "req-1",
      })}
      approval={makePendingApproval({
        payload: {
          plugin_bridge_target: true,
          tool_name: name,
          tool_input: { scene: "Chosen scene" },
        },
      })}
      onDecide={onDecide}
    />,
  );
  await user.click(screen.getByText("Allow always"));
  expect(screen.getByRole("group", { name })).toBeInTheDocument();
  expect(
    screen.queryByRole("group", {
      name: "mcp__codemux__codemux_call_plugin_tool",
    }),
  ).not.toBeInTheDocument();
  await user.click(screen.getByRole("menuitem", { name: /For this session/ }));
  expect(onDecide).toHaveBeenCalledWith({
    decision: "allow",
    updated_permissions: [
      {
        type: "addRules",
        rules: [{ toolName: name }],
        behavior: "allow",
        destination: "session",
      },
    ],
  });
});

describe("native chat launch result", () => {
  it("keeps another MCP server\'s launch result as an ordinary tool card", () => {
    render(<ToolCallCard item={makeTool({tool_name:"mcp__other__thread_launch",status:"done",result_content:JSON.stringify({thread_id:"foreign-chat"})})} approval={null} onDecide={vi.fn()} />);
    expect(screen.queryByRole("button", {name:"Open chat"})).not.toBeInTheDocument();
  });

  it.each(["codemux", "other"])("handles the real Codex dynamic envelope for %s", (server) => {
    openChat.mockClear();
    render(<ToolCallCard item={makeTool({tool_name:"dynamicToolCall",status:"done",input:{type:"dynamicToolCall",tool:`codemux_mcp__${server}__thread_launch`,arguments:{title:"Codex launch"}},result_content:{type:"dynamicToolCall",success:true,contentItems:[{type:"inputText",text:JSON.stringify({state:"accepted",thread_id:"codex-chat"})}]}})} approval={null} onDecide={vi.fn()} />);
    if (server === "other") {
      expect(screen.queryByRole("button", {name:"Open chat"})).not.toBeInTheDocument();
    } else {
      expect(screen.getByText("Started chat · Codex launch")).toBeInTheDocument();
      fireEvent.click(screen.getByRole("button",{name:"Open chat"}));
      expect(openChat).toHaveBeenCalledWith("codex-chat");
    }
  });

  it.each(["thread_launch", "mcp__codemux__thread_launch"])("opens a chat from %s through app navigation", (toolName) => {
    openChat.mockClear();
    render(<ToolCallCard item={makeTool({tool_name:toolName,status:"done",input:{title:"Parser review"},result_content:[{type:"text",text:JSON.stringify({state:"accepted",thread_id:"launched-chat"})}]})} approval={null} onDecide={vi.fn()} />);
    expect(screen.getByText("Started chat · Parser review")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button",{name:"Open chat"}));
    expect(openChat).toHaveBeenCalledWith("launched-chat");
  });
});
