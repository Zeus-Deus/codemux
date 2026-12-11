/// <reference types="@testing-library/jest-dom/vitest" />
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";

import { ContextHandoffDivider, ContextHandoffFailure } from "./ContextHandoff";
import { agentChatStartFreshWithSummary } from "@/tauri/commands";

vi.mock("@/tauri/commands", () => ({
  agentChatStartFreshWithSummary: vi.fn().mockResolvedValue(undefined),
}));

afterEach(cleanup);

describe("context handoff", () => {
  it("explains the session boundary in the transcript", () => {
    render(<ContextHandoffDivider />);
    const label = "Context full — continued in a fresh session with recent history";
    expect(screen.getByRole("separator", { name: label })).toHaveTextContent(label);
  });

  it("starts a fresh session for the failed turn", async () => {
    render(<ContextHandoffFailure threadId="chat" turnId="overflow" />);
    expect(screen.getByText("Context is full. Your message is saved in this chat.")).toBeVisible();
    fireEvent.click(screen.getByRole("button", { name: "Start fresh with summary" }));
    expect(agentChatStartFreshWithSummary).toHaveBeenCalledWith("chat", "overflow");
    await waitFor(() => expect(screen.getByRole("button", { name: "Start fresh with summary" })).toBeEnabled());
  });
});
