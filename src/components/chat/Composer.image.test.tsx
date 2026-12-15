/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  type RenderResult,
} from "@testing-library/react";
import { useState, type ComponentProps } from "react";

import { TooltipProvider } from "@/components/ui/tooltip";

vi.mock("@/tauri/commands", async (importActual) => {
  const actual = (await importActual()) as Record<string, unknown>;
  return {
    ...actual,
    listProjectFiles: vi.fn().mockResolvedValue([]),
    listProjectFolders: vi.fn().mockResolvedValue([]),
    listGithubIssuesByPath: vi.fn().mockResolvedValue([]),
    getGithubIssueByPath: vi.fn(),
    listSkills: vi.fn().mockResolvedValue([]),
    // Default to the "no image on clipboard" outcome so the fallback
    // stays inert for the clipboardData/fast-path and plain-text tests.
    // The fallback-specific tests override this per call.
    pasteClipboardImage: vi
      .fn()
      .mockRejectedValue(new Error("clipboard read_image failed")),
  };
});

import { Composer } from "./Composer";
import { pasteClipboardImage } from "@/tauri/commands";

const pasteClipboardImageMock =
  pasteClipboardImage as unknown as ReturnType<typeof vi.fn>;

type ComposerProps = ComponentProps<typeof Composer>;

function baseProps(): ComposerProps {
  return {
    draft: "",
    cwd: "/repo",
    provider: "claude",
    model: null,
    permissionMode: null,
    effort: null,
    contextWindow: null,
    activeModel: null,
    effortLabelMap: {},
    permissionModes: null,
    ultrathinkInBodyText: false,
    streaming: false,
    sessionReady: true,
    showProviderPicker: false,
    mode: "default",
    onDraftChange: vi.fn(),
    onSubmit: vi.fn(),
    onStop: vi.fn(),
    onProviderModelChange: vi.fn(),
    onModelChange: vi.fn(),
    onPermissionModeChange: vi.fn(),
    onEffortChange: vi.fn(),
    onContextWindowChange: vi.fn(),
    onModeActivate: vi.fn(),
    onModeRemove: vi.fn(),
  };
}

function ControlledComposer(props: Partial<ComposerProps> = {}) {
  const [draft, setDraft] = useState(props.draft ?? "");
  const baseline = baseProps();
  return (
    <Composer
      {...baseline}
      {...props}
      draft={draft}
      onDraftChange={(next) => {
        setDraft(next);
        props.onDraftChange?.(next);
      }}
    />
  );
}

function renderControlled(
  props: Partial<ComposerProps> = {},
): RenderResult {
  return render(
    <TooltipProvider>
      <ControlledComposer {...props} />
    </TooltipProvider>,
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

// JSDOM's File doesn't implement arrayBuffer in older environments.
// Force a stable polyfill so the Composer's await file.arrayBuffer()
// path is exercised the same way it would be in the browser.
beforeEach(() => {
  if (
    typeof File !== "undefined" &&
    !File.prototype.arrayBuffer
  ) {
    File.prototype.arrayBuffer = function () {
      return Promise.resolve(new ArrayBuffer(0));
    };
  }
});

function pngFile(name = "screenshot.png"): File {
  return new File([new Uint8Array([0x89, 0x50, 0x4e, 0x47])], name, {
    type: "image/png",
  });
}

describe("Composer image attach (Step 8 Stage 6)", () => {
  describe("paste handler", () => {
    it("keeps a remote paste on the device, including a clipboard with files but no items", () => {
      vi.stubGlobal("__CODEMUX_REMOTE__", true);
      pasteClipboardImageMock.mockClear();
      const onAttachImage = vi.fn();
      const { getByRole } = renderControlled({ onAttachImage });
      const textarea = getByRole("textbox");
      const file = pngFile();

      expect(fireEvent.paste(textarea, {
        clipboardData: { files: [], items: [], types: ["text/plain"] },
      })).toBe(true);
      expect(onAttachImage).not.toHaveBeenCalled();
      expect(fireEvent.paste(textarea, {
        clipboardData: { files: [file], items: [] },
      })).toBe(false);
      expect(onAttachImage).toHaveBeenCalledExactlyOnceWith(file);
      expect(pasteClipboardImageMock).not.toHaveBeenCalled();
    });

    it("reads every image item before the browser revokes clipboard access", async () => {
      const onAttachImage = vi.fn();
      const { getByRole } = renderControlled({ onAttachImage });
      const files = [pngFile("a.png"), pngFile("b.png")];
      let readable = true;
      const items = files.map((file) => ({
        kind: "file",
        type: file.type,
        getAsFile: () => readable ? file : null,
      }));
      fireEvent.paste(getByRole("textbox"), { clipboardData: { items, files: [] } });
      readable = false;
      await Promise.resolve();
      expect(onAttachImage).toHaveBeenCalledTimes(2);
      expect(onAttachImage.mock.calls[1]?.[0]).toBe(files[1]);
    });

    it("forwards every pasted image verbatim, in order, without the Rust fallback", async () => {
      // Type validation (e.g. rejecting SVG) lives in the parent's
      // handleAttachImage; Composer just hands each File over. The
      // clipboardData fast path must short-circuit — reading the OS
      // clipboard server-side is only for platforms that strip the image
      // (Linux/WebKit2GTK).
      pasteClipboardImageMock.mockClear();
      const onAttachImage = vi.fn();
      const { container } = renderControlled({ onAttachImage });
      const textarea = container.querySelector("textarea") as HTMLTextAreaElement;
      const a = pngFile("a.png");
      const svg = new File(["<svg/>"], "diagram.svg", { type: "image/svg+xml" });
      fireEvent.paste(textarea, {
        clipboardData: {
          items: [a, svg].map((file) => ({
            kind: "file",
            type: file.type,
            getAsFile: () => file,
          }) as unknown as DataTransferItem),
          files: [a, svg],
          types: ["Files"],
          getData: () => "",
        },
      });

      // The handler awaits each onAttachImage call serially; flush
      // pending microtasks so all iterations land before the assert.
      await new Promise((resolve) => setTimeout(resolve, 0));
      // Identity, not toEqual: jsdom Files compare equal regardless of order.
      expect(onAttachImage).toHaveBeenCalledTimes(2);
      expect(onAttachImage.mock.calls[0]?.[0]).toBe(a);
      expect(onAttachImage.mock.calls[1]?.[0]).toBe(svg);
      expect(pasteClipboardImageMock).not.toHaveBeenCalled();
    });

    it("does NOT intercept plain-text paste", () => {
      // Regression check: pasting "hello world" into the composer
      // must still type into the textarea. We assert this by
      // verifying onAttachImage is never called for a non-image
      // clipboard payload.
      const onAttachImage = vi.fn();
      const onDraftChange = vi.fn();
      const { container } = renderControlled({
        onAttachImage,
        onDraftChange,
      });
      const textarea = container.querySelector(
        "textarea",
      ) as HTMLTextAreaElement;

      fireEvent.paste(textarea, {
        clipboardData: {
          items: [
            {
              kind: "string",
              type: "text/plain",
              getAsFile: () => null,
            } as unknown as DataTransferItem,
          ],
          files: [],
          types: ["text/plain"],
          getData: () => "hello world",
        },
      });

      expect(onAttachImage).not.toHaveBeenCalled();
    });

  });

  // ── Linux/WebKit2GTK fallback ─────────────────────────────────────
  //
  // WebKit2GTK strips image payloads from the JS paste event, so
  // `clipboardData.items` is empty even when the OS clipboard holds a
  // screenshot. When the fast path finds nothing, Composer reads the
  // clipboard server-side via the `pasteClipboardImage` Rust command
  // and wraps the returned PNG bytes in a File for onAttachImage —
  // giving Ctrl+V the same end state as the "+" → Image… picker.
  describe("paste handler — Rust clipboard fallback", () => {
    it("reads the OS clipboard, attaches a File with the PNG bytes, and prevents the default paste", async () => {
      pasteClipboardImageMock.mockClear();
      const bytes = new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a]);
      pasteClipboardImageMock.mockResolvedValueOnce({
        bytes,
        mime: "image/png",
      });

      const onAttachImage = vi.fn();
      const { container } = renderControlled({ onAttachImage });
      const textarea = container.querySelector(
        "textarea",
      ) as HTMLTextAreaElement;

      // Mirrors WebKit2GTK: a real paste event fires but carries no image
      // items. The Rust command does the actual clipboard read.
      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: { items: [], files: [], types: [], getData: () => "" },
      });
      textarea.dispatchEvent(event);

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(pasteClipboardImageMock).toHaveBeenCalledTimes(1);
      expect(onAttachImage).toHaveBeenCalledTimes(1);
      // Prevented, so the image bytes are not typed into the textarea.
      expect(event.defaultPrevented).toBe(true);
      const file = onAttachImage.mock.calls[0]?.[0] as File;
      expect(file).toBeInstanceOf(File);
      expect(file.type).toBe("image/png");
      expect(file.name).toBe("pasted-image.png");
      // size is derived from the blob parts, so it proves the File was
      // constructed from exactly the fallback's PNG bytes. (We can't
      // assert byte-for-byte content here: the suite's beforeEach stubs
      // File.prototype.arrayBuffer — jsdom lacks a native one — to
      // return an empty buffer, mirroring how the handleAttachImage
      // tests exercise the read path.)
      expect(file.size).toBe(bytes.length);
    });

    it("stays silent and does not preventDefault when the clipboard has no image", async () => {
      // The Rust command rejects when the clipboard holds no image
      // (text-only). The handler must treat that as "let the default
      // paste run" — no attach, no preventDefault, plain text unharmed.
      pasteClipboardImageMock.mockClear();
      pasteClipboardImageMock.mockRejectedValueOnce(
        new Error("clipboard read_image failed"),
      );

      const onAttachImage = vi.fn();
      const { container } = renderControlled({ onAttachImage });
      const textarea = container.querySelector(
        "textarea",
      ) as HTMLTextAreaElement;

      const event = new Event("paste", { bubbles: true, cancelable: true });
      Object.defineProperty(event, "clipboardData", {
        value: {
          items: [],
          files: [],
          types: ["text/plain"],
          getData: () => "hello world",
        },
      });
      textarea.dispatchEvent(event);

      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(pasteClipboardImageMock).toHaveBeenCalledTimes(1);
      expect(onAttachImage).not.toHaveBeenCalled();
      // Not prevented → the browser's default plain-text paste proceeds.
      expect(event.defaultPrevented).toBe(false);
    });
  });

  describe("drop handler", () => {
    it("forwards image files dropped on the composer and ignores the rest", () => {
      const onAttachImage = vi.fn();
      const { getByTestId } = renderControlled({ onAttachImage });
      // The handler is attached to the rounded composer card.
      const wrapper = getByTestId("composer-wrapper");
      const file = pngFile();
      const txtFile = new File(["hi"], "notes.txt", { type: "text/plain" });
      fireEvent.drop(wrapper, {
        dataTransfer: { files: [txtFile, file], types: ["Files"] },
      });
      // Identity, not toEqual: jsdom Files compare equal to each other.
      expect(onAttachImage).toHaveBeenCalledTimes(1);
      expect(onAttachImage.mock.calls[0][0]).toBe(file);
    });

    it("dragOver with Files calls preventDefault so the drop is accepted", () => {
      const onAttachImage = vi.fn();
      const { container } = renderControlled({ onAttachImage });
      const textarea = container.querySelector(
        "textarea",
      ) as HTMLTextAreaElement;
      const wrapper = textarea.closest('[data-testid="composer-wrapper"]')!;

      const event = new Event("dragover", { bubbles: true, cancelable: true });
      // Pollute event with a synthetic dataTransfer so the handler
      // can read .types.
      Object.defineProperty(event, "dataTransfer", {
        value: { types: ["Files"] },
      });
      wrapper.dispatchEvent(event);
      expect(event.defaultPrevented).toBe(true);
    });

  });

  describe("+ → Image… picker entry", () => {
    it("renders enabled only when the model supports images, with a hint otherwise", () => {
      const { getByTestId, getByText, unmount } = renderControlled({
        modelSupportsImages: false,
      });
      fireEvent.click(getByTestId("composer-attach-button"));
      expect(getByTestId("slash-item-attach:image").getAttribute("data-disabled")).toBe("true");
      expect(getByText("Current model doesn't support images")).toBeInTheDocument();
      unmount();

      const enabled = renderControlled({ modelSupportsImages: true });
      fireEvent.click(enabled.getByTestId("composer-attach-button"));
      expect(enabled.getByTestId("slash-item-attach:image").getAttribute("data-disabled")).not.toBe("true");
    });

    it("clicking the enabled entry triggers the hidden file input", () => {
      // We can't open the OS file dialog under JSDOM; assert
      // that the input's `.click()` was invoked instead. That's
      // the contract the rest of the flow depends on.
      const onAttachImage = vi.fn();
      const { getByTestId } = renderControlled({
        modelSupportsImages: true,
        onAttachImage,
      });
      fireEvent.click(getByTestId("composer-attach-button"));
      const fileInput = getByTestId(
        "composer-image-file-input",
      ) as HTMLInputElement;
      const clickSpy = vi.spyOn(fileInput, "click");
      fireEvent.click(getByTestId("slash-item-attach:image"));
      // The actual click is dispatched in a requestAnimationFrame
      // so the popup unmount completes first. Flush rAF.
      return new Promise<void>((resolve) => {
        requestAnimationFrame(() => {
          expect(clickSpy).toHaveBeenCalled();
          resolve();
        });
      });
    });

    it("the hidden file input forwards each picked File to onAttachImage", async () => {
      const onAttachImage = vi.fn();
      const { getByTestId } = renderControlled({ onAttachImage });
      const input = getByTestId(
        "composer-image-file-input",
      ) as HTMLInputElement;
      const a = pngFile("one.png");
      const b = pngFile("two.png");
      // JSDOM doesn't allow direct assignment to .files; mock it
      // with defineProperty so onChange sees the values.
      Object.defineProperty(input, "files", { value: [a, b] });
      fireEvent.change(input);
      // The handler awaits each call; flush microtasks so both
      // iterations land before the assert.
      await new Promise((resolve) => setTimeout(resolve, 0));
      expect(onAttachImage).toHaveBeenCalledTimes(2);
      expect(onAttachImage.mock.calls[0]?.[0]).toBe(a);
      expect(onAttachImage.mock.calls[1]?.[0]).toBe(b);
    });
  });

  describe("5MB soft warning", () => {
    let nextId = 0;
    function imgAttachment(bytes: number) {
      const id = `img-${++nextId}`;
      return {
        id,
        kind: "image" as const,
        ref: `image:${id}`,
        metadata: { label: "x.png", bytes },
        resolvedImage: {
          mime: "image/png",
          // Allocating a real 5MB Uint8Array makes the test slow on
          // CI; use a length-only stub. The total-bytes computation
          // reads `bytes.length` only.
          bytes: { length: bytes } as unknown as Uint8Array<ArrayBuffer>,
        },
      };
    }

    it("shows the warning only once total image bytes exceed 5MB", () => {
      const { queryByTestId, unmount } = renderControlled({
        stagedAttachments: [imgAttachment(2 * 1024 * 1024)],
      });
      expect(queryByTestId("composer-image-size-warning")).toBeNull();
      unmount();
      const over = renderControlled({
        stagedAttachments: [
          imgAttachment(3 * 1024 * 1024),
          imgAttachment(3 * 1024 * 1024),
        ],
      });
      const warning = over.getByTestId("composer-image-size-warning");
      expect(warning.textContent).toContain("Total image size");
      expect(warning.textContent).toContain("MB");
    });
  });
});
