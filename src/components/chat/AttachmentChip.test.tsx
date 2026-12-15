/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render as rtlRender } from "@testing-library/react";
import type { ReactElement } from "react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { mockMobileLayout } from "@/components/mobile/test-layout";
import { useRemoteConnectionStore } from "@/remote/remote-connection-store";

import { AttachmentChip } from "./AttachmentChip";
import type { Attachment } from "@/stores/agent-chat-store";

// The app mounts one TooltipProvider at the root; tests supply it the same way.
const render = (ui: ReactElement) => rtlRender(ui, { wrapper: TooltipProvider });

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

function makeAttachment(overrides: Partial<Attachment> = {}): Attachment {
  return {
    id: "att-1",
    kind: "file",
    ref: "src/components/chat/Composer.tsx",
    metadata: { label: "Composer.tsx", lineCount: 421 },
    ...overrides,
  };
}

const renderChip = (attachment: Attachment, onRemove = vi.fn()) =>
  render(<AttachmentChip attachment={attachment} onRemove={onRemove} />);

describe("AttachmentChip", () => {
  it("explains an upload failure on tap and lets the user retry after reconnecting", () => {
    mockMobileLayout();
    const connection = useRemoteConnectionStore.getState();
    const onRetry = vi.fn();
    const onRemove = vi.fn();
    const attachment = makeAttachment({
      kind: "image",
      metadata: { label: "photo.png", error: "Failed to stage image: Connection lost" },
    });
    connection.setReconnecting("Desktop");
    try {
      const { getByRole, getByText, queryByTestId } = render(
        <AttachmentChip attachment={attachment} onRemove={onRemove} onRetryUpload={onRetry} />,
      );
      fireEvent.click(getByRole("button", { name: "Attachment error for photo.png" }));
      expect(getByRole("dialog", { name: "Upload failed" })).toBeVisible();
      expect(getByText("Connection lost")).toBeInTheDocument();
      expect(getByRole("button", { name: "Reconnect to retry" })).toBeDisabled();
      expect(queryByTestId("attachment-chip-tooltip")).toBeNull();
      act(() => connection.setConnected("Desktop"));
      fireEvent.click(getByRole("button", { name: "Retry upload" }));
      expect(onRetry).toHaveBeenCalledOnce();
      expect(onRemove).not.toHaveBeenCalled();
    } finally {
      act(() => useRemoteConnectionStore.setState(connection, true));
    }
  });

  describe("session handoff kind", () => {
    it("renders a compact provider-neutral conversation chip", () => {
      const attachment = makeAttachment({
        kind: "session",
        ref: "thread-auth",
        metadata: {
          label: "Harden authentication",
          mentionToken: "harden-auth-123456",
          sourceProvider: "codex",
          messageCount: 18,
          includedMessageCount: 12,
          isContextTruncated: true,
        },
        resolvedContent: "User:\nFix auth",
      });
      const { getByRole, getByText } = renderChip(attachment);
      const chip = getByRole("status");
      expect(chip).toHaveAttribute("data-attachment-kind", "session");
      expect(chip.className).toContain("bg-sel");
      expect(getByText("Harden authentication")).toBeInTheDocument();
    });

    it("shows a summary status and summarizer details", () => {
      const attachment = makeAttachment({
        kind: "session",
        ref: "thread-summary",
        metadata: {
          label: "Provider handoff",
          handoffKind: "summary",
          summaryCached: true,
          sourceProvider: "codex",
          summarizerModel: "gpt-5.6-luna",
          summarizerEffort: "low",
          messageCount: 24,
          includedMessageCount: 24,
          fullHistoryAvailable: true,
        },
        resolvedContent: "## Goal\nContinue the work",
      });
      const { getByText, getByTestId } = renderChip(attachment);
      expect(getByText("Summary")).toBeInTheDocument();
      expect(getByTestId("session-handoff-kind")).toHaveTextContent("Summary");
    });
  });

  describe("file kind", () => {
    it("renders the label and line count on a neutral soft fill with no border", () => {
      const { getByText, getByRole, queryByTestId } = renderChip(makeAttachment());
      expect(getByText("Composer.tsx")).toBeInTheDocument();
      expect(getByText("421L")).toBeInTheDocument();
      expect(queryByTestId("attachment-chip-truncation")).toBeNull();
      const chip = getByRole("status");
      expect(chip).toHaveAttribute("data-attachment-kind", "file");
      expect(chip).toHaveAttribute("data-tint", "neutral");
      expect(chip).toHaveClass("text-foreground", "bg-sel", "rounded-sm");
      // A chip is a soft fill, never a box.
      expect(chip.className.split(/\s+/)).not.toContain("border");
    });

    it("omits the line-count slot when lineCount is undefined", () => {
      const { queryByText } = renderChip(makeAttachment({ metadata: { label: "image.png" } }));
      expect(queryByText(/L$/)).toBeNull();
    });
  });

  it("renders a spinner instead of the kind icon when isLoading is true", () => {
    const { getByTestId } = renderChip(
      makeAttachment({ metadata: { label: "Loading…", isLoading: true } }),
    );
    expect(getByTestId("attachment-chip-spinner")).toBeInTheDocument();
  });

  it("renders an error indicator when metadata.error is set", () => {
    const { getByLabelText } = renderChip(
      makeAttachment({ metadata: { label: "broken.ts", error: "fetch failed" } }),
    );
    expect(getByLabelText("error: fetch failed")).toBeInTheDocument();
  });

  it("removes by id from X without also firing the chip-body click handler", () => {
    const onRemove = vi.fn();
    const onChipClick = vi.fn();
    const { getByLabelText, getByRole } = render(
      <div onClick={onChipClick}>
        <AttachmentChip attachment={makeAttachment()} onRemove={onRemove} />
      </div>,
    );
    // Click the chip body — outer handler fires.
    fireEvent.click(getByRole("status"));
    expect(onChipClick).toHaveBeenCalledTimes(1);
    onChipClick.mockClear();
    // Click the X — outer handler should NOT fire.
    fireEvent.click(getByLabelText("Remove Composer.tsx"));
    expect(onChipClick).not.toHaveBeenCalled();
    expect(onRemove).toHaveBeenCalledWith("att-1");
  });

  describe("kind variants render distinct colors", () => {
    // Merged PRs use the purple chart-4 token to match the GitMerge icon
    // tint, not the muted tone shared by closed/draft.
    it.each<[Attachment["kind"], Attachment["metadata"]["state"], string]>([
      ["issue", "open", "bg-ok-soft"],
      ["issue", "closed", "text-muted-foreground"],
      ["pr", "open", "bg-ok-soft"],
      ["pr", "merged", "text-chart-4"],
      ["pr", "draft", "text-muted-foreground"],
      ["pr", "closed", "text-muted-foreground"],
      ["image", undefined, "bg-sel"],
    ])("%s (%s) uses %s", (kind, state, token) => {
      const { getByRole } = renderChip(
        makeAttachment({ kind, metadata: { label: "#42 · x", ...(state ? { state } : {}) } }),
      );
      const className = getByRole("status").className;
      expect(className).toContain(token);
      if (state === "merged") expect(className).not.toContain("text-muted-foreground");
    });

    it("folder uses the same neutral color as files but a different icon", () => {
      const { getByRole, getByLabelText } = renderChip(
        makeAttachment({ kind: "folder", metadata: { label: "src/components" } }),
      );
      expect(getByRole("status")).toHaveAttribute("data-tint", "neutral");
      expect(getByLabelText(/folder attachment/)).toBeInTheDocument();
    });
  });

  describe("image thumbnail preview", () => {
    /** jsdom implements neither half of the object-URL API, so patch both
     *  onto the real `URL` and assert the created URL is used and revoked. */
    function stubObjectUrls() {
      const created: Blob[] = [];
      const revoked: string[] = [];
      URL.createObjectURL = vi.fn((blob: Blob) => {
        created.push(blob);
        return `blob:mock-${created.length}`;
      });
      URL.revokeObjectURL = vi.fn((url: string) => void revoked.push(url));
      return { created, revoked };
    }

    afterEach(() => {
      // Unmount before dropping the stubs — the cleanup effect calls
      // revokeObjectURL, and this hook runs before the file-level cleanup.
      cleanup();
      Reflect.deleteProperty(URL, "createObjectURL");
      Reflect.deleteProperty(URL, "revokeObjectURL");
    });

    const imageAttachment = () =>
      makeAttachment({
        kind: "image",
        ref: "image:att-1",
        metadata: { label: "pasted-image.png", bytes: 2048 },
        resolvedImage: {
          mime: "image/png",
          bytes: new Uint8Array([1, 2, 3, 4]),
        },
      });

    it("renders the actual image in the taller preview shape and revokes it on unmount", () => {
      const { created, revoked } = stubObjectUrls();
      const { getByTestId, getByRole, unmount } = renderChip(imageAttachment());
      expect(getByTestId("attachment-chip-thumbnail")).toHaveAttribute("src", "blob:mock-1");
      expect(created[0].type).toBe("image/png");
      const chip = getByRole("status");
      expect(chip).toHaveAttribute("data-preview", "true");
      expect(chip).toHaveClass("h-7", "pl-0.5");
      // Removed chips must not leak their object URL.
      unmount();
      expect(revoked).toEqual(["blob:mock-1"]);
    });

    it("falls back to the icon chip when the image fails to decode", () => {
      stubObjectUrls();
      const { getByTestId, queryByTestId, getByRole } = renderChip(imageAttachment());
      fireEvent.error(getByTestId("attachment-chip-thumbnail"));
      expect(queryByTestId("attachment-chip-thumbnail")).toBeNull();
      expect(getByRole("status").className).not.toContain("h-7");
      expect(getByRole("status").className).toContain("px-2");
    });

    it("opens the shared lightbox when the preview chip is pressed", () => {
      stubObjectUrls();
      const { getByTestId } = renderChip(imageAttachment());
      fireEvent.click(getByTestId("attachment-chip-preview-trigger"));
      const expanded = getByTestId("attachment-chip-lightbox-image");
      expect(expanded).toHaveAttribute("src", "blob:mock-1");
      expect(expanded).toHaveAttribute("alt", "pasted-image.png");
    });

    it("does not open the lightbox when the remove button is pressed", () => {
      stubObjectUrls();
      const onRemove = vi.fn();
      const { getByLabelText, queryByTestId } = renderChip(imageAttachment(), onRemove);
      fireEvent.click(getByLabelText("Remove pasted-image.png"));
      expect(onRemove).toHaveBeenCalledWith("att-1");
      expect(queryByTestId("attachment-chip-lightbox-image")).toBeNull();
    });

    it("offers no zoom target for non-image chips", () => {
      const { queryByTestId } = renderChip(makeAttachment());
      expect(queryByTestId("attachment-chip-preview-trigger")).toBeNull();
    });

    it("keeps the icon while the bytes are still resolving", () => {
      stubObjectUrls();
      const { getByTestId, queryByTestId } = renderChip(
        makeAttachment({ kind: "image", metadata: { label: "pasted-image.png", isLoading: true } }),
      );
      expect(getByTestId("attachment-chip-spinner")).toBeInTheDocument();
      expect(queryByTestId("attachment-chip-thumbnail")).toBeNull();
    });
  });

  describe("truncation indicator", () => {
    // The plain "3000L" line-count slot is suppressed when truncated so the
    // line count is not rendered twice.
    it.each([
      [{}, "preview/3000L"],
      [{ lineCountLowerBound: true }, "preview/≥3000L"],
    ])("renders a preview label for a truncated file %j", (extra, label) => {
      const { getByTestId, queryByText } = renderChip(
        makeAttachment({ metadata: { label: "huge.ts", lineCount: 3000, isTruncated: true, ...extra } }),
      );
      expect(getByTestId("attachment-chip-truncation").textContent).toBe(label);
      expect(queryByText("3000L")).toBeNull();
    });

    it("hides the truncation slot for non-file kinds even when isTruncated is set", () => {
      const { queryByTestId } = renderChip(
        makeAttachment({ kind: "folder", metadata: { label: "src", lineCount: 100, isTruncated: true } }),
      );
      expect(queryByTestId("attachment-chip-truncation")).toBeNull();
    });
  });

  describe("PR expand affordance", () => {
    function makePrAttachment(metadata: Partial<Attachment["metadata"]> = {}): Attachment {
      return {
        id: "pr-1",
        kind: "pr",
        ref: "!42",
        metadata: { label: "#42 dark mode", state: "open", ...metadata },
      };
    }

    // Hidden while loading so the user can't double-toggle.
    it.each([
      ["a wired PR", makePrAttachment(), true, true],
      ["no onToggleExpand", makePrAttachment(), false, false],
      ["a non-PR kind", makeAttachment({ kind: "file" }), true, false],
      ["a loading PR", makePrAttachment({ isLoading: true }), true, false],
    ])("shows the expand button only for %s", (_, attachment, wired, shown) => {
      const { queryByTestId } = render(
        <AttachmentChip
          attachment={attachment}
          onRemove={vi.fn()}
          onToggleExpand={wired ? vi.fn() : undefined}
        />,
      );
      expect(queryByTestId("attachment-chip-expand") !== null).toBe(shown);
    });

    it("calls onToggleExpand with the attachment id and stops propagation", () => {
      const onToggle = vi.fn();
      const onChipClick = vi.fn();
      const { getByTestId } = render(
        <div onClick={onChipClick}>
          <AttachmentChip
            attachment={makePrAttachment()}
            onRemove={vi.fn()}
            onToggleExpand={onToggle}
          />
        </div>,
      );
      fireEvent.click(getByTestId("attachment-chip-expand"));
      expect(onToggle).toHaveBeenCalledWith("pr-1");
      expect(onChipClick).not.toHaveBeenCalled();
    });

    it("flips aria-pressed and tooltip copy when expandFullDiff is true", () => {
      const { getByTestId } = render(
        <AttachmentChip
          attachment={makePrAttachment({ expandFullDiff: true })}
          onRemove={vi.fn()}
          onToggleExpand={vi.fn()}
        />,
      );
      const btn = getByTestId("attachment-chip-expand");
      expect(btn.getAttribute("aria-pressed")).toBe("true");
      expect(btn.getAttribute("aria-label")).toBe("Show filenames only");
    });
  });
});
