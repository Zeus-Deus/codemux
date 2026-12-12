import { act, cleanup, render } from "@testing-library/react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import type { ChatViewItem } from "@/lib/agent-chat/types";
import { ChatTranscript } from "./ChatTranscript";
import { TranscriptCacheProvider } from "./transcript-cache";
import { TranscriptBindingContext } from "./transcript-cache-binding";

const trace = vi.hoisted(() => ({ enabled: true, ready: vi.fn() }));
vi.mock("@/lib/perf/interaction-trace", () => ({
  isInteractionTraceEnabled: () => trace.enabled,
  markPaneReady: trace.ready,
}));
// Rows start hidden (opacity 0), the way the virtualizer parks them.
vi.mock("./MessageList", () => ({
  MessageList: ({ workspaceId }: { workspaceId: string }) => (
    <div data-slot="transcript-list">
      <div data-testid={workspaceId} style={{ opacity: 0 }}>
        <div data-index="0">answer</div>
      </div>
    </div>
  ),
}));
const messages: ChatViewItem[] = [
  { kind: "assistant_message", id: "a", seq: 1, text: "Newest answer", streaming: false, turn_id: "t" },
];
const props = {
  messages,
  streaming: false,
  workspaceId: "ws-a",
  threadKey: "thread-a",
  onRespondToRequest: vi.fn(),
  onAcceptPlan: vi.fn(),
  onRejectPlan: vi.fn(),
};
function cachedTree(id: string) {
  return <TranscriptCacheProvider activeKey={id} validKeys={["a", "b"]}>
    <TranscriptBindingContext.Provider value={{ key: id, workspaceId: id, threadKey: id, provider: "claude", cwd: "/project" }}>
      <ChatTranscript key={id} workspaceId={id} threadKey={id} provider="claude" cwd="/project" streaming={false}
        messages={[{ kind: "assistant_message", id, seq: 1, text: id, turn_id: "t", streaming: false }]}
        onRespondToRequest={vi.fn()} onAcceptPlan={vi.fn()} onRejectPlan={vi.fn()} />
    </TranscriptBindingContext.Provider>
  </TranscriptCacheProvider>;
}
beforeEach(() => {
  vi.useFakeTimers();
  trace.enabled = true;
  trace.ready.mockClear();
  vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({
    width: 400, height: 100, top: 20, bottom: 120, left: 0, right: 400,
  } as DOMRect);
});
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.useRealTimers();
});

it("reports the owning workspace only after virtualized content is visible", () => {
  const view = render(<ChatTranscript {...props} />);
  vi.advanceTimersByTime(100);
  expect(trace.ready).not.toHaveBeenCalled();
  view.getByTestId("ws-a").style.opacity = "1";
  vi.advanceTimersByTime(40);
  expect(trace.ready).toHaveBeenCalledExactlyOnceWith("agent-chat", { target: "ws-a" });
});

it("cancels the old thread's pending readiness on a thread/workspace change", () => {
  const view = render(<ChatTranscript {...props} />);
  view.getByTestId("ws-a").style.opacity = "1";
  vi.advanceTimersToNextFrame();
  view.rerender(<ChatTranscript {...props} workspaceId="ws-b" threadKey="thread-b" />);
  view.getByTestId("ws-b").style.opacity = "1";
  vi.advanceTimersByTime(40);
  expect(trace.ready).toHaveBeenCalledExactlyOnceWith("agent-chat", { target: "ws-b" });
});

it("does not declare an empty transcript text-ready", () => {
  render(<ChatTranscript {...props} messages={[]} />);
  expect(vi.getTimerCount()).toBe(0);
  expect(trace.ready).not.toHaveBeenCalled();
});

it("cancels outgoing cache probes, ignores parked rows, and marks the freshly visible cache slot", () => {
  const view = render(cachedTree("a"));
  const a = view.getByTestId("a");
  a.style.opacity = "1";
  act(() => vi.advanceTimersToNextFrame());
  view.rerender(cachedTree("b"));
  act(() => vi.advanceTimersByTime(80));
  expect(trace.ready).not.toHaveBeenCalled();
  view.getByTestId("b").style.opacity = "1";
  act(() => vi.advanceTimersByTime(40));
  expect(trace.ready).toHaveBeenCalledExactlyOnceWith("agent-chat", { target: "b" });
  trace.ready.mockClear();
  view.rerender(cachedTree("a"));
  expect(view.getByTestId("a")).toBe(a);
  expect(trace.ready).not.toHaveBeenCalled();
  act(() => vi.advanceTimersByTime(40));
  expect(trace.ready).toHaveBeenCalledExactlyOnceWith("agent-chat", { target: "a" });
  expect(vi.getTimerCount()).toBe(0);
});

it("does not poll transcript or cache DOM with tracing disabled", () => {
  trace.enabled = false;
  const view = render(cachedTree("a"));
  view.rerender(cachedTree("b"));
  view.rerender(cachedTree("a"));
  expect(vi.getTimerCount()).toBe(0);
  expect(trace.ready).not.toHaveBeenCalled();
});
