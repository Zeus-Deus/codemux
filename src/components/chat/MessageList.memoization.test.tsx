/// <reference types="@testing-library/jest-dom/vitest" />
/** Prop-stability contract for the virtual list: every value handed to
 *  LegendList that is not derived from the transcript itself must keep its
 *  identity across renders, or the list re-does work the memo boundaries
 *  above it were meant to prevent. */
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, render } from "@testing-library/react";

import type {
  AssistantMessageItem,
  ChatViewItem,
} from "@/lib/agent-chat/types";
import * as references from "@/lib/agent-chat/reference-cwd";
import * as transcript from "./transcript-slots";
import * as controls from "./always-render-keys";

const { listPropsLog } = vi.hoisted(() => ({
  listPropsLog: { entries: [] as Record<string, any>[] },
}));

vi.mock("@legendapp/list/react", async () => {
  const React = await import("react");
  return {
    LegendList: React.forwardRef(function LegendListMock(
      props: Record<string, any>,
      ref: React.ForwardedRef<any>,
    ) {
      listPropsLog.entries.push(props);
      React.useImperativeHandle(ref, () => ({
        getScrollableNode: () => document.createElement("div"),
        getState: () => ({ isAtEnd: true, listen: () => () => undefined }),
        scrollToEnd: () => Promise.resolve(),
        scrollToIndex: () => Promise.resolve(),
      }));
      return <div data-slot="transcript-list" />;
    }),
  };
});

const { MessageList } = await import("./MessageList");

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  listPropsLog.entries = [];
});

function assistantMsg(seq: number, text: string): AssistantMessageItem {
  return {
    kind: "assistant_message",
    id: `am-${seq}`,
    seq,
    turn_id: "turn-1",
    text,
    streaming: false,
  };
}

const noopHandlers = {
  onRespondToRequest: vi.fn(),
  onAcceptPlan: vi.fn(),
  onRejectPlan: vi.fn(),
};

describe("MessageList prop stability", () => {
  it("keeps keyExtractor, itemsAreEqual and getItemType at module identity", () => {
    const messages: ChatViewItem[] = [assistantMsg(0, "a")];
    const { rerender } = render(
      <MessageList messages={messages} {...noopHandlers} />,
    );
    rerender(
      <MessageList
        messages={[...messages, assistantMsg(1, "b")]}
        {...noopHandlers}
      />,
    );

    const [first, ...rest] = listPropsLog.entries;
    expect(rest.length).toBeGreaterThan(0);
    for (const props of rest) {
      expect(props.keyExtractor).toBe(first.keyExtractor);
      expect(props.itemsAreEqual).toBe(first.itemsAreEqual);
      expect(props.getItemType).toBe(first.getItemType);
    }
  });

  it("keeps the list header element stable until the session start actually moves", () => {
    const messages: ChatViewItem[] = [assistantMsg(0, "a")];
    const { rerender } = render(
      <MessageList
        messages={messages}
        sessionStartedAt={1700000000000}
        {...noopHandlers}
      />,
    );
    rerender(
      <MessageList
        messages={[...messages, assistantMsg(1, "b")]}
        sessionStartedAt={1700000000000}
        {...noopHandlers}
      />,
    );

    const [first, ...rest] = listPropsLog.entries;
    for (const props of rest) {
      expect(props.ListHeaderComponent).toBe(first.ListHeaderComponent);
    }
    rerender(
      <MessageList
        messages={messages}
        sessionStartedAt={1700000009999}
        {...noopHandlers}
      />,
    );
    const last = listPropsLog.entries[listPropsLog.entries.length - 1];
    expect(last.ListHeaderComponent).not.toBe(first.ListHeaderComponent);
  });

  it("skips entirely when every prop is unchanged (memo boundary)", () => {
    const messages: ChatViewItem[] = [assistantMsg(0, "a")];
    const element = <MessageList messages={messages} {...noopHandlers} />;
    const { rerender } = render(element);
    const renders = listPropsLog.entries.length;
    rerender(<MessageList messages={messages} {...noopHandlers} />);
    expect(listPropsLog.entries.length).toBe(renders);
  });
});

describe("MessageList derivation cache", () => {
  it("remounts an unchanged snapshot without sorting or rebuilding history derivations", () => {
    const messages: ChatViewItem[] = [
      { kind: "assistant_message", id: "a", seq: 2, text: "done", streaming: false, turn_id: "t" },
      { kind: "user_message", id: "u", seq: 1, text: "go" },
    ];
    const slice = vi.spyOn(messages, "slice");
    const builders = [
      vi.spyOn(transcript, "buildTranscriptSlots"),
      vi.spyOn(transcript, "reuseTranscriptSlots"),
      vi.spyOn(references, "assistantReferenceCwds"),
      vi.spyOn(references, "assistantReferencePaths"),
      vi.spyOn(controls, "deriveAlwaysRenderKeys"),
    ];
    const first = render(<MessageList messages={messages} {...noopHandlers} />);
    const data = listPropsLog.entries[listPropsLog.entries.length - 1].data;
    expect(data.map((slot: transcript.TranscriptSlot) => slot.messageId)).toEqual(["u", "a"]);
    const calls = builders.map((builder) => builder.mock.calls.length);
    const sorts = slice.mock.calls.length;
    first.unmount();
    render(<MessageList messages={messages} {...noopHandlers} />);
    expect(builders.map((builder) => builder.mock.calls.length)).toEqual(calls);
    expect(slice).toHaveBeenCalledTimes(sorts);
    expect(listPropsLog.entries[listPropsLog.entries.length - 1].data).toBe(data);
  });

  it("does not cache provider, workspace, cwd or action closures with the shared data", () => {
    const messages: ChatViewItem[] = [
      { kind: "assistant_message", id: "a", seq: 1, text: "done", streaming: false, turn_id: "t" },
    ];
    const first = render(<MessageList messages={messages} provider="claude" workspaceId="one" cwd="/one" {...noopHandlers} />);
    const data = listPropsLog.entries[listPropsLog.entries.length - 1].data;
    first.unmount();
    const onAcceptPlan = vi.fn();
    const next = render(<MessageList messages={messages} provider="codex" workspaceId="two" cwd="/two" {...noopHandlers} onAcceptPlan={onAcceptPlan} />);
    const props = listPropsLog.entries[listPropsLog.entries.length - 1];
    expect(props.data).toBe(data);
    expect(next.container.querySelector("[data-provider]")?.getAttribute("data-provider")).toBe("codex");
    const rowProps = props.renderItem({ item: data[0] }).props.children.props;
    expect(rowProps.workspaceId).toBe("two");
    expect(rowProps.cwd).toBe("/two");
    expect(rowProps.onAcceptPlan).toBe(onAcceptPlan);
  });
});
