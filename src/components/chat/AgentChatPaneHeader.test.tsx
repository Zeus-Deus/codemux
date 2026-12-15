/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, render as rtlRender } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";

const render = (ui: Parameters<typeof rtlRender>[0]) =>
  rtlRender(ui, { wrapper: TooltipProvider });

import type {
  AgentChatProviderKind,
  PaneNodeSnapshot,
} from "@/tauri/types";

vi.mock("@/tauri/commands", () => ({
  agentChatListMessages: vi.fn().mockResolvedValue([]),
  agentChatListMessagesAfter: vi.fn().mockResolvedValue([]),
  agentChatStartSession: vi.fn().mockResolvedValue("thread-new"),
  agentChatStopSession: vi.fn().mockResolvedValue(undefined),
  closePane: vi.fn().mockResolvedValue(undefined),
  splitPane: vi.fn().mockResolvedValue(undefined),
}));

vi.mock("@/lib/toast", () => ({
  toast: {
    error: vi.fn(),
    info: vi.fn(),
    success: vi.fn(),
    warning: vi.fn(),
  },
}));

type SessionSelectorStubProps = {
  workspaceId: string;
  cwd: string | null;
  activeThreadId: string | null;
  onSelect: (record: import("@/tauri/commands").AgentChatSessionRecord) => void;
  onNewChat: () => void;
};
const lastSessionSelectorProps: { current: SessionSelectorStubProps | null } = {
  current: null,
};
vi.mock("@/components/chat/SessionSelector", () => ({
  SessionSelector: (props: SessionSelectorStubProps) => {
    lastSessionSelectorProps.current = props;
    return <button data-testid="session-selector-stub">stub</button>;
  },
}));

vi.mock("@/stores/app-store", async () => {
  const actual = await vi.importActual<typeof import("@/stores/app-store")>(
    "@/stores/app-store",
  );
  return {
    ...actual,
    findWorkspaceIdForPane: () => "ws-1",
    useAppStore: vi.fn((selector: (s: unknown) => unknown) =>
      selector({
        appState: {
          active_workspace_id: "ws-1",
          workspaces: [
            {
              workspace_id: "ws-1",
              cwd: "/projects/foo",
            },
          ],
        },
      }),
    ),
  };
});

import { AgentChatPaneHeader } from "./AgentChatPaneHeader";
import {
  agentChatListMessages,
  agentChatListMessagesAfter,
  agentChatStartSession,
  agentChatStopSession,
  type AgentChatSessionRecord,
} from "@/tauri/commands";
import { toast } from "@/lib/toast";
import { useAgentChatStore } from "@/stores/agent-chat-store";

afterEach(() => {
  cleanup();
  lastSessionSelectorProps.current = null;
});

function makeAgentChatPane(): Extract<PaneNodeSnapshot, { kind: "agent_chat" }> {
  return {
    kind: "agent_chat",
    pane_id: "pane-1",
    provider: "claude" as AgentChatProviderKind,
    cwd: "/projects/foo",
    thread_id: "thread-old",
  } as Extract<PaneNodeSnapshot, { kind: "agent_chat" }>;
}

function makeRecord(
  overrides: Partial<AgentChatSessionRecord> = {},
): AgentChatSessionRecord {
  return {
    thread_id: "thread-resume-source",
    sdk_session_id: "sdk-uuid",
    workspace_id: "ws-1",
    cwd: "/projects/foo",
    provider: "claude",
    title: "Old chat",
    created_at: "2026-04-24 12:00:00",
    last_active_at: "2026-04-24 12:00:00",
    model: null,
    effort: null,
    context_window: null,
    permission_mode: null,
    ...overrides,
  };
}

function renderHeader() {
  const pane = makeAgentChatPane();
  return render(
    <AgentChatPaneHeader
      pane={pane}
      isActive
      onPointerDown={() => {}}
    />,
  );
}

describe("AgentChatPaneHeader — resume hydration", () => {
  beforeEach(() => {
    useAgentChatStore.setState({ threads: {} });
    vi.mocked(agentChatListMessages).mockReset();
    vi.mocked(agentChatListMessagesAfter).mockReset();
    vi.mocked(agentChatStartSession).mockReset();
    vi.mocked(agentChatStopSession).mockReset();
    vi.mocked(toast.error).mockReset();
    vi.mocked(toast.success).mockReset();
    vi.mocked(toast.warning).mockReset();
    vi.mocked(agentChatListMessages).mockResolvedValue([]);
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue([]);
    vi.mocked(agentChatStartSession).mockResolvedValue("thread-new");
    vi.mocked(agentChatStopSession).mockResolvedValue(undefined);
  });

  it("reads the picked record's transcript BEFORE start_session", async () => {
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue([
      {
        id: 1,
        payload: JSON.stringify({ type: "user_message", thread_id: "x", text: "hi" }),
      },
    ]);
    renderHeader();
    expect(lastSessionSelectorProps.current).not.toBeNull();
    const onSelect = lastSessionSelectorProps.current!.onSelect;
    await onSelect(makeRecord({ thread_id: "thread-source" }));

    expect(vi.mocked(agentChatListMessagesAfter)).toHaveBeenCalledWith(
      "thread-source",
      null,
    );
    expect(vi.mocked(agentChatStartSession)).toHaveBeenCalledTimes(1);
    const listOrder =
      vi.mocked(agentChatListMessagesAfter).mock.invocationCallOrder[0];
    const startOrder =
      vi.mocked(agentChatStartSession).mock.invocationCallOrder[0];
    expect(listOrder).toBeLessThan(startOrder);
  });

  it("hydrates the new local thread id with the loaded payloads", async () => {
    const payload = JSON.stringify({
      type: "user_message",
      thread_id: "x",
      text: "hello from history",
    });
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue([
      { id: 7, payload },
    ]);

    renderHeader();
    const onSelect = lastSessionSelectorProps.current!.onSelect;
    await onSelect(makeRecord());

    const [, , input] = vi.mocked(agentChatStartSession).mock.calls[0];
    const newThreadId = (input as { thread_id: string }).thread_id;
    expect(newThreadId).toMatch(/^chat-pane-1-\d+$/);

    const slice = useAgentChatStore.getState().threads[newThreadId];
    expect(slice).toBeDefined();
    expect(slice.messages).toHaveLength(1);
    if (slice.messages[0].kind === "user_message") {
      expect(slice.messages[0].text).toBe("hello from history");
    }
    expect(slice.lastPersistedEventId).toBe(7);
  });

  it("does NOT hydrate when the picked record has no payloads", async () => {
    vi.mocked(agentChatListMessagesAfter).mockResolvedValue([]);
    renderHeader();
    await lastSessionSelectorProps.current!.onSelect(makeRecord());

    const threads = useAgentChatStore.getState().threads;
    const seeded = threads["thread-new"];
    expect(seeded).toBeDefined();
    expect(seeded.messages).toHaveLength(0);
  });

  it("continues with start_session when the transcript read rejects", async () => {
    vi.mocked(agentChatListMessagesAfter).mockRejectedValue(
      new Error("db locked"),
    );
    renderHeader();
    await lastSessionSelectorProps.current!.onSelect(makeRecord());
    expect(vi.mocked(agentChatStartSession)).toHaveBeenCalledTimes(1);
    expect(vi.mocked(toast.error)).not.toHaveBeenCalled();
  });

  it("surfaces an error toast when start_session itself fails", async () => {
    vi.mocked(agentChatStartSession).mockRejectedValue(
      new Error("provider down"),
    );
    renderHeader();
    await lastSessionSelectorProps.current!.onSelect(makeRecord());
    expect(vi.mocked(toast.error)).toHaveBeenCalled();
  });

  it("warns and bails when the picked record has no sdk_session_id", async () => {
    renderHeader();
    await lastSessionSelectorProps.current!.onSelect(
      makeRecord({ sdk_session_id: null }),
    );
    expect(vi.mocked(agentChatListMessagesAfter)).not.toHaveBeenCalled();
    expect(vi.mocked(agentChatStartSession)).not.toHaveBeenCalled();
    expect(vi.mocked(toast.warning)).toHaveBeenCalled();
  });

  it("stops the existing live session before resuming", async () => {
    renderHeader();
    await lastSessionSelectorProps.current!.onSelect(makeRecord());
    expect(vi.mocked(agentChatStopSession)).toHaveBeenCalledWith(
      "claude",
      "thread-old",
    );
    const stopOrder =
      vi.mocked(agentChatStopSession).mock.invocationCallOrder[0];
    const startOrder =
      vi.mocked(agentChatStartSession).mock.invocationCallOrder[0];
    expect(stopOrder).toBeLessThan(startOrder);
  });

  it("succeeds when stop_session rejects (stale dead session)", async () => {
    vi.mocked(agentChatStopSession).mockRejectedValueOnce(
      new Error("session_not_found"),
    );
    renderHeader();
    await lastSessionSelectorProps.current!.onSelect(makeRecord());
    expect(vi.mocked(agentChatStartSession)).toHaveBeenCalledTimes(1);
  });
});
