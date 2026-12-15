import { describe, expect, it, vi } from "vitest";
import { act, render, renderHook, screen, waitFor } from "@testing-library/react";

import type { ChatViewItem } from "@/lib/agent-chat/types";
import type { ChatForkOrigin } from "@/tauri/types";

import { ChatForkButton, ChatForkProvider, useChatForkOrigin } from "./ChatFork";

const commands = vi.hoisted(() => ({
  agentChatForkOrigin: vi.fn(),
  agentChatOpenSearchResult: vi.fn(),
}));
vi.mock("@/tauri/commands", () => commands);

const events = vi.hoisted(() => ({
  merged: null as ((payload: { survivor: string; merged: string[] }) => void) | null,
}));
vi.mock("@/tauri/events", () => ({
  onAgentChatSessionsMerged: vi.fn(
    (cb: (payload: { survivor: string; merged: string[] }) => void) => {
      events.merged = cb;
      return Promise.resolve(() => {});
    },
  ),
}));

const origin: ChatForkOrigin = {
  source_thread_id: "source",
  source_title: "Fix the parser",
  source_exists: true,
  boundary_message_id: 7,
};

describe("useChatForkOrigin", () => {
  it("does not query desktop-only fork metadata for a paired chat", () => {
    vi.stubGlobal("__CODEMUX_REMOTE__", true);
    try {
      events.merged = null;
      commands.agentChatForkOrigin.mockClear();
      const { result } = renderHook(() => useChatForkOrigin("paired"));
      expect(result.current).toBeNull();
      expect(commands.agentChatForkOrigin).not.toHaveBeenCalled();
      expect(events.merged).toBeNull();
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("reads the lineage again once a reopened fork is merged into the chat", async () => {
    // The pane is bound to the reopened thread before its lineage moves.
    commands.agentChatForkOrigin.mockResolvedValueOnce(null).mockResolvedValue(origin);
    const { result } = renderHook(() => useChatForkOrigin("reopened"));
    await waitFor(() => expect(events.merged).not.toBeNull());
    await waitFor(() => expect(commands.agentChatForkOrigin).toHaveBeenCalledTimes(1));
    expect(result.current).toBeNull();

    act(() => events.merged?.({ survivor: "another-chat", merged: ["old"] }));
    expect(commands.agentChatForkOrigin).toHaveBeenCalledTimes(1);

    act(() => events.merged?.({ survivor: "reopened", merged: ["fork"] }));
    await waitFor(() => expect(result.current).toEqual(origin));
    expect(commands.agentChatForkOrigin).toHaveBeenLastCalledWith("reopened");

    // Its source reopened in another pane: the link must follow it.
    const moved = { ...origin, source_thread_id: "source-reopened" };
    commands.agentChatForkOrigin.mockResolvedValue(moved);
    act(() => events.merged?.({ survivor: "source-reopened", merged: ["source"] }));
    await waitFor(() => expect(result.current).toEqual(moved));
  });

  it("reads again when a merge lands while the first read is in flight", async () => {
    let answer: (value: ChatForkOrigin) => void = () => {};
    commands.agentChatForkOrigin.mockReset();
    commands.agentChatForkOrigin
      .mockReturnValueOnce(new Promise<ChatForkOrigin>((resolve) => (answer = resolve)))
      .mockResolvedValue({ ...origin, source_thread_id: "source-reopened" });
    const { result } = renderHook(() => useChatForkOrigin("fork"));
    await waitFor(() => expect(commands.agentChatForkOrigin).toHaveBeenCalledTimes(1));
    act(() => events.merged?.({ survivor: "source-reopened", merged: ["source"] }));
    act(() => answer(origin));
    await waitFor(() => expect(result.current?.source_thread_id).toBe("source-reopened"));
  });
});

const messages: ChatViewItem[] = [
  { id: "prompt", kind: "user_message", text: "Check the parser.", seq: 1, source_event_id: 1 },
  { id: "reply", kind: "assistant_message", text: "The parser tests pass.", seq: 2, turn_id: "turn", streaming: false },
];

it.each(["claude", "codex", "opencode", "cursor", "grok", "antigravity", "hermes", "acp"] as const)(
  "offers the fork menu from a settled %s reply",
  async (provider) => {
    commands.agentChatForkOrigin.mockResolvedValue(null);
    const view = render(
      <ChatForkProvider threadId="t1" workspaceId="ws1" provider={provider} messages={messages} enabled busy={false}>
        <ChatForkButton itemId="reply" />
      </ChatForkProvider>,
    );
    expect(await screen.findByRole("button", { name: "Fork chat from here" })).toBeTruthy();

    view.rerender(
      <ChatForkProvider threadId="t1" workspaceId="ws1" provider={provider} messages={messages} enabled busy>
        <ChatForkButton itemId="reply" />
      </ChatForkProvider>,
    );
    expect(screen.queryByRole("button", { name: "Fork chat from here" })).toBeNull();
  },
);
