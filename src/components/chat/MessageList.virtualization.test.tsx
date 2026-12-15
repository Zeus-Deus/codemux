/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";

import type {
  AssistantMessageItem,
  ChatViewItem,
} from "@/lib/agent-chat/types";

import { MessageList } from "./MessageList";

const renderCounts = new Map<string, number>();
vi.mock("./AssistantMessage", () => ({
  AssistantMessage: ({ item }: { item: AssistantMessageItem }) => {
    renderCounts.set(item.id, (renderCounts.get(item.id) ?? 0) + 1);
    return <div data-am-row>{item.text}</div>;
  },
}));

const WINDOW_SIZE = 12;

const { lastListProps, listView } = vi.hoisted(() => ({
  lastListProps: { current: null as Record<string, any> | null },
  listView: { start: null as number | null, rowHeight: 100 },
}));

vi.mock("@legendapp/list/react", async () => {
  const React = await import("react");
  return {
    LegendList: React.forwardRef(function LegendListMock(
      props: Record<string, any>,
      ref: React.ForwardedRef<any>,
    ) {
      lastListProps.current = props;
      const [, forceRender] = React.useReducer((n: number) => n + 1, 0);
      const nodeRef = React.useRef<HTMLDivElement>(null);
      React.useImperativeHandle(ref, () => ({
        getScrollableNode: () => nodeRef.current,
        getState: () => ({
          isAtEnd: listView.start === null,
          data: props.data,
          scroll: (listView.start ?? 0) * listView.rowHeight,
          scrollLength: 500,
          positionAtIndex: (index: number) => index * listView.rowHeight,
          sizeAtIndex: () => listView.rowHeight,
          elementAtIndex: () => null,
          listen: () => () => undefined,
        }),
        scrollToEnd: () => {
          listView.start = null;
          forceRender();
          return Promise.resolve();
        },
        scrollToIndex: (params: { index: number }) => {
          listView.start = params.index;
          forceRender();
          return Promise.resolve();
        },
        scrollToOffset: (params: { offset: number }) => {
          listView.start = Math.floor(params.offset / listView.rowHeight);
          forceRender();
          return Promise.resolve();
        },
      }));
      const maxStart = Math.max(0, props.data.length - WINDOW_SIZE);
      const start =
        listView.start === null
          ? maxStart
          : Math.max(0, Math.min(listView.start, maxStart));
      return (
        <div ref={nodeRef} data-slot="transcript-list">
          {props.ListHeaderComponent}
          {props.data
            .slice(start, start + WINDOW_SIZE)
            .map((item: unknown, offset: number) => {
              const index = start + offset;
              return (
                <React.Fragment key={props.keyExtractor(item, index)}>
                  {props.renderItem({ item, index })}
                </React.Fragment>
              );
            })}
          {props.ListFooterComponent}
        </div>
      );
    }),
  };
});

afterEach(() => {
  cleanup();
  renderCounts.clear();
  lastListProps.current = null;
  listView.start = null;
  listView.rowHeight = 100;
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

function renderList(messages: ChatViewItem[]) {
  return render(<MessageList messages={messages} {...noopHandlers} />);
}

describe("MessageList virtualization & memoization", () => {
  it("keeps the mounted DOM bounded for a long transcript", () => {
    const messages: ChatViewItem[] = [];
    for (let i = 0; i < 1000; i++) {
      messages.push(assistantMsg(i, `message body ${i}`));
    }
    renderList(messages);

    expect(document.querySelectorAll("[data-am-row]")).toHaveLength(12);
    expect(screen.getByText("message body 999")).toBeInTheDocument();
    expect(screen.queryByText("message body 0")).not.toBeInTheDocument();
    expect(lastListProps.current).toMatchObject({
      drawDistance: 1000,
      estimatedItemSize: 112,
      initialScrollAtEnd: true,
      recycleItems: false,
      maintainVisibleContentPosition: { data: true, size: true },
    });
  });

  it("re-renders exactly one mounted leaf for a streaming token delta", () => {
    const initial: ChatViewItem[] = [];
    for (let i = 0; i < 12; i++) {
      initial.push(assistantMsg(i, `message body ${i}`));
    }
    const { rerender } = renderList(initial);
    const before = new Map(renderCounts);

    const next = initial.slice();
    next[11] = assistantMsg(11, "message body 11 plus-token");
    rerender(<MessageList messages={next} {...noopHandlers} />);

    expect(screen.getByText("message body 11 plus-token")).toBeInTheDocument();
    for (let i = 0; i < 11; i++) {
      expect(renderCounts.get(`am-${i}`)).toBe(before.get(`am-${i}`));
    }
    expect(renderCounts.get("am-11")).toBe((before.get("am-11") ?? 0) + 1);
  });

  it("puts every windowed row on the shared chat column with symmetric gutters", () => {
    renderList([assistantMsg(0, "message body 0")]);

    expect(lastListProps.current?.className).toContain(
      "[scrollbar-gutter:stable_both-edges]",
    );
    const rails = document.querySelectorAll(`.${CSS.escape("max-w-[49.5rem]")}`);
    expect(rails).toHaveLength(3);
    for (const rail of rails) {
      expect(rail).toHaveClass("mx-auto", "w-full", "max-w-[49.5rem]", "px-4");
    }
  });

  it("pins data, item, viewport, and footer growth while following", () => {
    renderList([assistantMsg(0, "message body 0")]);
    expect(lastListProps.current?.maintainScrollAtEnd).toEqual({
      animated: false,
      on: {
        dataChange: true,
        footerLayout: true,
        itemLayout: true,
        layout: true,
      },
    });
    expect(lastListProps.current?.maintainScrollAtEndThreshold).toBe(0.03);
  });
});

describe("MessageList anchored new-turn contract (windowed list)", () => {
  async function flushFrames(count = 4) {
    for (let i = 0; i < count; i++) {
      await act(
        () => new Promise<void>((r) => requestAnimationFrame(() => r())),
      );
    }
  }

  function hydratedTranscript(count: number): ChatViewItem[] {
    const messages: ChatViewItem[] = [];
    for (let i = 0; i < count; i++) {
      messages.push(assistantMsg(i, `message body ${i}`));
    }
    return messages;
  }

  const prompt: ChatViewItem = {
    kind: "user_message",
    id: "um-sent",
    seq: 10_000,
    text: "the prompt I just sent",
    clientNonce: "nonce-sent",
  };

  function measureAnchor() {
    const config = lastListProps.current?.anchoredEndSpace;
    expect(config).toBeDefined();
    act(() => {
      config.onReady?.({
        anchorIndex: config.anchorIndex,
        anchorKey: "um-sent",
        size: 320,
      });
    });
  }

  it("surfaces a send from deep history, even after a workspace away/back", async () => {
    const history = hydratedTranscript(500);
    const { unmount } = render(
      <MessageList messages={history} threadKey="thread-1" {...noopHandlers} />,
    );
    listView.start = 40;
    unmount();

    const sent = [...history, prompt];
    render(
      <MessageList
        messages={sent}
        threadKey="thread-1"
        sendAnchor={{ clientNonce: "nonce-sent", nonce: 1 }}
        showThinking
        streaming
        {...noopHandlers}
      />,
    );
    measureAnchor();
    await flushFrames();

    expect(screen.getByText("the prompt I just sent")).toBeInTheDocument();
    expect(screen.getByRole("status", { name: "Agent is working" })).toBeInTheDocument();
    expect(screen.queryByText("Jump to latest")).toBeNull();
  });

  it("stays windowed while the anchor reserves response space", async () => {
    const sent = [...hydratedTranscript(500), prompt];
    render(
      <MessageList
        messages={sent}
        threadKey="thread-1"
        sendAnchor={{ clientNonce: "nonce-sent", nonce: 1 }}
        {...noopHandlers}
      />,
    );
    measureAnchor();
    await flushFrames();

    expect(
      document.querySelectorAll("[data-am-row]").length,
    ).toBeLessThanOrEqual(12);
    expect(lastListProps.current).toMatchObject({
      drawDistance: 1000,
      recycleItems: false,
    });
    expect(lastListProps.current?.anchoredEndSpace).toMatchObject({
      anchorIndex: 500,
      anchorOffset: 16,
    });
    expect(lastListProps.current?.maintainScrollAtEnd).toBe(false);
  });

  it("re-reserves space without re-parking on a remount under a live anchor", async () => {
    const positioned = { current: null as number | null };
    const sent = [...hydratedTranscript(500), prompt];
    const { unmount } = render(
      <MessageList
        messages={sent}
        threadKey="thread-1"
        sendAnchor={{ clientNonce: "nonce-sent", nonce: 1 }}
        positionedNonceRef={positioned}
        showThinking
        streaming
        {...noopHandlers}
      />,
    );
    measureAnchor();
    await flushFrames();
    expect(screen.getByText("the prompt I just sent")).toBeInTheDocument();
    expect(positioned.current).toBe(1);
    unmount();

    listView.start = null;
    render(
      <MessageList
        messages={sent}
        threadKey="thread-1"
        sendAnchor={{ clientNonce: "nonce-sent", nonce: 1 }}
        positionedNonceRef={positioned}
        {...noopHandlers}
      />,
    );
    measureAnchor();
    await flushFrames();

    expect(lastListProps.current?.anchoredEndSpace).toMatchObject({
      anchorIndex: 500,
    });
    expect(lastListProps.current?.maintainScrollAtEnd).toBe(false);
    expect(screen.getByText("the prompt I just sent")).toBeInTheDocument();
  });

  it("opens at the latest row on remount once the anchor is gone", async () => {
    const sent = [...hydratedTranscript(500), prompt];
    listView.start = null;
    render(
      <MessageList
        messages={sent}
        threadKey="thread-1"
        sendAnchor={null}
        {...noopHandlers}
      />,
    );
    await flushFrames();

    expect(lastListProps.current?.anchoredEndSpace).toBeUndefined();
    expect(lastListProps.current?.maintainScrollAtEnd).not.toBe(false);
    expect(screen.getByText("the prompt I just sent")).toBeInTheDocument();
    expect(screen.getByText("message body 499")).toBeInTheDocument();
    expect(screen.queryByText("message body 480")).toBeNull();
  });

  it("resolves the anchor by nonce when a queued follow-up lands after it", async () => {
    const queued: ChatViewItem = {
      kind: "user_message",
      id: "um-queued",
      seq: 10_001,
      text: "queued follow-up",
      clientNonce: "nonce-queued",
      queued: { queuedId: "q-1" },
    };
    render(
      <MessageList
        messages={[...hydratedTranscript(20), prompt, queued]}
        threadKey="thread-1"
        sendAnchor={{ clientNonce: "nonce-sent", nonce: 1 }}
        {...noopHandlers}
      />,
    );
    expect(lastListProps.current?.anchoredEndSpace?.anchorIndex).toBe(20);
  });
});
