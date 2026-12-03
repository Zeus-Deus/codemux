/// <reference types="@testing-library/jest-dom/vitest" />
import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";

import { TooltipProvider } from "@/components/ui/tooltip";
import type { ToolCallItem } from "@/lib/agent-chat/types";
import * as clipboard from "@/lib/clipboard";

import { ToolCallBody } from "./ToolCallBodies";

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
});

function makeTool(overrides: Partial<ToolCallItem> = {}): ToolCallItem {
  return {
    kind: "tool_call",
    id: "tool-1",
    seq: 0,
    tool_use_id: "tu-1",
    tool_name: "Bash",
    input: {},
    status: "done",
    result_content: null,
    approval_request_id: null,
    ...overrides,
  };
}

describe("BashToolBody", () => {
  it("shows the command and tail of stdout", () => {
    const lines = Array.from({ length: 15 }, (_, i) => `line ${i + 1}`).join(
      "\n",
    );
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Bash",
          input: { command: "ls -la" },
          result_content: lines,
        })}
      />,
    );
    expect(screen.getByText(/ls -la/)).toBeInTheDocument();
    expect(screen.getByText(/line 15/)).toBeInTheDocument();
    // Lines outside the tail should not be rendered.
    const output = () => document.querySelector("pre")?.textContent ?? "";
    expect(output().startsWith("line 6\n")).toBe(true);

    // The footer opens the whole output in place, and closes it again.
    fireEvent.click(screen.getByRole("button", { name: "Show all 15 lines" }));
    expect(output()).toBe(lines);
    expect(document.querySelector("pre")?.className).toContain("max-h-[60vh]");
    fireEvent.click(screen.getByRole("button", { name: "Show last 10 lines" }));
    expect(output().startsWith("line 6\n")).toBe(true);
  });

  it("offers copy for the command and the output", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Bash",
          input: { command: "ls -la" },
          result_content: "a\nb",
        })}
      />,
    );
    expect(screen.getByRole("button", { name: "Copy command" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Copy output" })).toBeInTheDocument();
  });

  it("shows a non-zero exit code badge", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Bash",
          input: { command: "false" },
          result_content: "command failed\nexit code: 7",
          status: "error",
        })}
      />,
    );
    expect(screen.getByText(/exit 7/)).toBeInTheDocument();
  });

  it("uses the reported exit code when shell output mentions a different one", () => {
    render(
      <ToolCallBody
        item={makeTool({
          input: { command: "npm test" },
          result_content: { text: "A child reported exit code 1", exitCode: 7 },
          status: "error",
        })}
      />,
    );
    expect(screen.getByText("A child reported exit code 1")).toBeInTheDocument();
    expect(screen.getByLabelText("Exit code 7")).toBeInTheDocument();
  });

  it("does not infer an exit code from structured shell output with no reported code", () => {
    render(
      <ToolCallBody
        item={makeTool({
          input: { command: "cat build.log" },
          result_content: { text: "A child reported exit code 1", exitCode: null },
        })}
      />,
    );
    expect(screen.getByText("A child reported exit code 1")).toBeInTheDocument();
    expect(screen.queryByLabelText("Exit code 1")).not.toBeInTheDocument();
  });

  it("renders shell content blocks alongside the reported exit code", () => {
    render(
      <ToolCallBody
        item={makeTool({
          input: { command: "npm run lint", cwd: "/workspace/frontend" },
          result_content: { content: [{ type: "text", text: "Lint failed" }], exitCode: 3 },
          status: "error",
        })}
      />,
    );
    expect(screen.getByText("Lint failed")).toBeInTheDocument();
    expect(screen.getByLabelText("Exit code 3")).toBeInTheDocument();
  });

  it.each([
    {
      text: "Build output\n",
      content: [{ type: "terminal", terminalId: "build-terminal" }],
      exitCode: 4,
    },
    {
      content: [
        { type: "text", text: "Build output\n" },
        { type: "terminal", terminalId: "build-terminal" },
      ],
      exitCode: 4,
    },
  ])("displays and copies only shell text when a result includes a terminal reference", async (result) => {
    const copy = vi.spyOn(clipboard, "copyToClipboard").mockResolvedValue(true);
    const { container } = render(
      <ToolCallBody item={makeTool({ result_content: result, status: "error" })} />,
    );

    expect(container.querySelector("pre")?.textContent).toBe("Build output\n");
    expect(screen.getByLabelText("Exit code 4")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Copy output" }));
    await waitFor(() => expect(copy).toHaveBeenCalledExactlyOnceWith("Build output\n"));
  });

  it("does not show an exit badge for clean success", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Bash",
          input: { command: "true" },
          result_content: "ok",
        })}
      />,
    );
    expect(screen.queryByText(/exit /)).not.toBeInTheDocument();
  });
});

describe("ReadToolBody", () => {
  it("shows file path with line range and a preview of the result", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Read",
          input: { file_path: "src/foo.ts", offset: 1, limit: 50 },
          result_content: Array.from({ length: 50 }, (_, i) => `row${i + 1}`).join(
            "\n",
          ),
        })}
      />,
    );
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    expect(screen.getByText(/L1-50/)).toBeInTheDocument();
    // Only the first 5 lines should be visible.
    expect(screen.getByText(/row1/)).toBeInTheDocument();
    expect(screen.queryByText(/row50/)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show all 50 lines" }));
    expect(screen.getByText(/row50/)).toBeInTheDocument();
  });

  it("renders only the path when there is no result yet", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Read",
          input: { file_path: "src/foo.ts" },
          status: "running",
          result_content: null,
        })}
      />,
    );
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    expect(screen.queryByText(/Read \d+/)).not.toBeInTheDocument();
  });
});

describe("GrepToolBody", () => {
  it("shows match count, locations, and truncates after 5", () => {
    const result = [
      "src/a.ts:10:foo()",
      "src/a.ts:20:bar()",
      "src/b.ts:5:foo()",
      "src/b.ts:15:foo()",
      "src/c.ts:1:foo()",
      "src/c.ts:2:foo()",
      "src/d.ts:3:foo()",
    ].join("\n");
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Grep",
          input: { pattern: "foo", path: "src" },
          result_content: result,
        })}
      />,
    );
    expect(screen.getByText("foo")).toBeInTheDocument();
    expect(screen.getByText(/in src/)).toBeInTheDocument();
    expect(screen.getByText(/7 matches/)).toBeInTheDocument();
    // 5th match should be visible, 6th should not.
    expect(screen.getByText("src/c.ts:1")).toBeInTheDocument();
    expect(screen.queryByText("src/d.ts:3")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show 2 more matches" }));
    expect(screen.getByText("src/d.ts:3")).toBeInTheDocument();
  });
});

describe("WebFetchToolBody", () => {
  it("renders the URL as a link and shows the page title (first line)", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "WebFetch",
          input: { url: "https://example.com/x" },
          result_content: "Example Domain — title line\nrest of body...",
        })}
      />,
    );
    const link = screen.getByRole("link") as HTMLAnchorElement;
    expect(link.href).toBe("https://example.com/x");
    expect(screen.getByText(/Example Domain/)).toBeInTheDocument();
  });
});

describe("EditToolBody", () => {
  it("renders a diff card computed from the tool input (old_string/new_string)", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Edit",
          input: {
            file_path: "src/foo.ts",
            old_string: "old line",
            new_string: "new line a\nnew line b",
          },
        })}
      />,
      // The diff card's copy button carries a Tooltip.
      { wrapper: TooltipProvider },
    );
    // Filename header.
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    // +N/−N counts come from the computed diff, not the model's prose:
    // one removed line, two added lines.
    expect(screen.getByText("+2")).toBeInTheDocument();
    expect(screen.getByText("−1")).toBeInTheDocument();
    // The removed and added line text render in the body.
    expect(screen.getByText("old line")).toBeInTheDocument();
    expect(screen.getByText("new line a")).toBeInTheDocument();
    expect(screen.getByText("new line b")).toBeInTheDocument();
  });

  it("renders an all-added diff for a Write (no old text)", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Write",
          input: { file_path: "src/new.ts", content: "export const a = 1;" },
        })}
      />,
      // The diff card's copy button carries a Tooltip.
      { wrapper: TooltipProvider },
    );
    expect(screen.getByText("src/new.ts")).toBeInTheDocument();
    expect(screen.getByText("+1")).toBeInTheDocument();
    expect(screen.getByText("−0")).toBeInTheDocument();
    expect(screen.getByText("export const a = 1;")).toBeInTheDocument();
  });
});

describe("ToolCallBody fallback", () => {
  it("renders a generic block for unknown tools", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "MysteryTool",
          input: { foo: "bar" },
          result_content: "raw output",
        })}
      />,
    );
    expect(screen.getByText("raw output")).toBeInTheDocument();
  });
});

// ---------------------------------------------------------------------------
// Edge cases
// ---------------------------------------------------------------------------

describe("BashToolBody edge cases", () => {
  it("with empty result_content (still running) shows only the command, no exit badge", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Bash",
          input: { command: "sleep 1" },
          status: "running",
          result_content: null,
        })}
      />,
    );
    expect(screen.getByText(/sleep 1/)).toBeInTheDocument();
    expect(screen.queryByText(/exit/)).not.toBeInTheDocument();
    expect(screen.queryByText(/Show all/)).not.toBeInTheDocument();
  });

  it("with very large output (1000+ lines) renders only the last 10 + the hidden-count footer", () => {
    const total = 1500;
    const lines = Array.from({ length: total }, (_, i) => `row${i + 1}`).join(
      "\n",
    );
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Bash",
          input: { command: "yes | head -1500" },
          result_content: lines,
        })}
      />,
    );
    // Tail is the last 10 lines — row1500 visible, row1 not.
    expect(screen.getByText(/row1500/)).toBeInTheDocument();
    expect(screen.queryByText(/^row1$/)).not.toBeInTheDocument();
    // Hidden count = total - tail (10).
    expect(
      screen.getByRole("button", { name: `Show all ${total} lines` }),
    ).toBeInTheDocument();
  });
});

describe("ReadToolBody edge cases", () => {
  it("renders no range label when neither offset nor limit is set", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Read",
          input: { file_path: "src/foo.ts" },
          result_content: "line1\nline2",
        })}
      />,
    );
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    // No L1+, no L1-50 — no range string at all.
    expect(screen.queryByText(/^L\d/)).not.toBeInTheDocument();
  });

  it("with empty file_path doesn't render the path block (and doesn't crash)", () => {
    const { container } = render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Read",
          input: { file_path: "" },
          result_content: null,
        })}
      />,
    );
    // No path text and no preview; container renders the wrapper div
    // but no children — stays mounted without throwing.
    expect(container.firstChild).not.toBeNull();
    expect(container.querySelectorAll("pre")).toHaveLength(0);
  });
});

describe("GrepToolBody edge cases", () => {
  it("with zero matches falls back to the raw ToolCallBlock", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Grep",
          input: { pattern: "needle", path: "src" },
          result_content: "Found 0 matches",
        })}
      />,
    );
    // The pattern/path header still renders.
    expect(screen.getByText("needle")).toBeInTheDocument();
    // The "Found ..." raw line is filtered out by parseGrepMatches
    // (lines starting with `Found` are skipped), so we hit the empty
    // branch and render the raw result via ToolCallBlock.
    expect(screen.getByText(/Found 0 matches/)).toBeInTheDocument();
    // No "X match(es)" structured-results pill should render — that
    // wrapper paragraph only appears in the populated branch (it would
    // be the inline-paragraph "<n> match(es)" header next to the <ul>).
    expect(
      screen.queryByText(/^\d+ match(es)?$/),
    ).not.toBeInTheDocument();
  });

  it("with files-with-matches output (just paths, no line:content) treats each line as a path-only match", () => {
    const result = ["src/a.ts", "src/b.ts", "src/c.ts"].join("\n");
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Grep",
          input: { pattern: "foo" },
          result_content: result,
        })}
      />,
    );
    expect(screen.getByText(/3 matches/)).toBeInTheDocument();
    expect(screen.getByText("src/a.ts")).toBeInTheDocument();
    expect(screen.getByText("src/b.ts")).toBeInTheDocument();
    expect(screen.getByText("src/c.ts")).toBeInTheDocument();
  });
});

describe("WebFetchToolBody edge cases", () => {
  it("with a prompt field but no result yet shows the prompt block (no title)", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "WebFetch",
          input: {
            url: "https://example.com/x",
            prompt: "Summarize the page",
          },
          status: "running",
          result_content: null,
        })}
      />,
    );
    const link = screen.getByRole("link") as HTMLAnchorElement;
    expect(link.href).toBe("https://example.com/x");
    expect(screen.getByText(/Summarize the page/)).toBeInTheDocument();
  });
});

describe("EditToolBody edge cases", () => {
  it("with no result_content (still running) shows only the path, no stats", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Edit",
          input: { file_path: "src/foo.ts" },
          status: "running",
          result_content: null,
        })}
      />,
    );
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    // No +/- stats block when the result hasn't landed yet.
    expect(screen.queryByText(/^\+\d/)).not.toBeInTheDocument();
    expect(screen.queryByText(/^−\d/)).not.toBeInTheDocument();
  });

  it("with a result that has no diff markers falls back to the ToolCallBlock", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "Edit",
          input: { file_path: "src/foo.ts" },
          result_content: "File updated successfully.",
        })}
      />,
    );
    // Path renders.
    expect(screen.getByText("src/foo.ts")).toBeInTheDocument();
    // Stats parser returns null for no `^+`/`^-` lines; fall through
    // to the ToolCallBlock with the raw content.
    expect(
      screen.getByText("File updated successfully."),
    ).toBeInTheDocument();
  });
});

describe("WebFetchToolBody URL scheme allowlist", () => {
  it.each([
    ["javascript:alert(1)"],
    ["data:text/html,<script>alert(1)</script>"],
    ["file:///etc/passwd"],
    ["vbscript:msgbox(1)"],
    ["chrome://settings"],
    ["not-even-a-url"],
  ])("renders %s as plain text, not a link", (url) => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "WebFetch",
          input: { url },
          result_content: "",
        })}
      />,
    );
    // The URL string still appears (so the user knows what was
    // attempted) but as a span, not an anchor.
    expect(screen.getByText(url)).toBeInTheDocument();
    expect(screen.queryByRole("link")).not.toBeInTheDocument();
  });

  it.each([
    ["http://example.com/x"],
    ["https://example.com/y"],
    ["https://sub.example.com:8443/path?q=1#frag"],
  ])("renders %s as a link with target=_blank rel=noopener noreferrer", (url) => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "WebFetch",
          input: { url },
          result_content: "",
        })}
      />,
    );
    const link = screen.getByRole("link") as HTMLAnchorElement;
    expect(link.href).toBe(new URL(url).href);
    expect(link.getAttribute("target")).toBe("_blank");
    expect(link.getAttribute("rel")).toContain("noopener");
    expect(link.getAttribute("rel")).toContain("noreferrer");
  });
});

describe("GenericToolBody edge cases", () => {
  it("with both null result and null input renders nothing without crashing", () => {
    const { container } = render(
      <ToolCallBody
        item={makeTool({
          tool_name: "MysteryTool",
          input: null as unknown as Record<string, unknown>,
          result_content: null,
        })}
      />,
    );
    // GenericToolBody returns `null` when both result and input are
    // null — the surrounding wrapper from ToolCallBody is also a bare
    // return, so there is no rendered output at all.
    expect(container.firstChild).toBeNull();
  });
});

describe("Tool result images", () => {
  it("returns keyboard focus to the remote image control after dismissal or approval", async () => {
    render(<ToolCallBody item={makeTool({ result_content: [
      { type: "image_url", image_url: { url: "https://private.example.test/proof.png" } },
    ] })} />);

    const trigger = screen.getByRole("button", { name: "Load remote image" });
    trigger.focus();
    await userEvent.keyboard("{Enter}");
    await waitFor(() => expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus());
    await userEvent.keyboard("{Escape}");
    await waitFor(() => expect(trigger).toHaveFocus());

    await userEvent.keyboard("{Enter}");
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(trigger).toHaveFocus());

    await userEvent.keyboard("{Enter}");
    await userEvent.click(screen.getByRole("button", { name: "Load image" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open image" })).toHaveFocus());

    fireEvent.error(screen.getByRole("img"));
    const retry = screen.getByRole("button", { name: "Retry image" });
    expect(retry).toHaveFocus();
    await userEvent.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Open image" })).toHaveFocus();
  });

  it("keeps confirmation actions outside the scrollable long image address", () => {
    const url = `https://private.example.test/${"a".repeat(4096)}`;
    render(<ToolCallBody item={makeTool({ result_content: [
      { type: "image_url", image_url: { url } },
    ] })} />);

    fireEvent.click(screen.getByRole("button", { name: "Load remote image" }));

    const dialog = screen.getByRole("alertdialog");
    const details = screen.getByRole("region", { name: "Image confirmation details" });
    const address = screen.getByRole("region", { name: "Full image URL" });
    expect(dialog).toHaveClass("max-h-[calc(100dvh-2rem)]", "overflow-hidden");
    expect(details).toHaveClass("min-h-0", "overflow-y-auto");
    expect(details).toHaveAttribute("tabindex", "0");
    expect(screen.getByText("private.example.test")).toBeInTheDocument();
    expect(address).toHaveTextContent(url);
    expect(address).toHaveClass("max-h-48", "overflow-y-auto");
    expect(address).toHaveAttribute("tabindex", "0");
    expect(dialog.querySelector("[data-slot='alert-dialog-footer']")?.parentElement).toBe(dialog);
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Load image" })).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("requires confirmation before loading an untrusted URL image", () => {
    const url = "https://private.example.test/screenshot.png";
    render(<ToolCallBody item={makeTool({ result_content: [
      { type: "image_url", image_url: { url } },
    ] })} />);

    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load remote image" }));
    expect(screen.getByRole("alertdialog")).toHaveTextContent(url);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("img")).not.toBeInTheDocument();

    fireEvent.click(screen.getByRole("button", { name: "Load remote image" }));
    fireEvent.click(screen.getByRole("button", { name: "Load image" }));
    expect(screen.getByRole("img")).toHaveAttribute("src", url);
    expect(screen.getByRole("img")).toHaveAttribute("referrerpolicy", "no-referrer");
  });

  it("requires a new confirmation if an approved URL image changes", () => {
    const prefix = "https://private.example.test/very-long-screenshot-name-";
    const item = (url: string) => makeTool({ result_content: [
      { type: "image_url", image_url: { url } },
    ] });
    const view = render(<ToolCallBody item={item(`${prefix}one.png`)} />);
    fireEvent.click(screen.getByRole("button", { name: "Load remote image" }));
    fireEvent.click(screen.getByRole("button", { name: "Load image" }));
    expect(screen.getByRole("img")).toHaveAttribute("src", `${prefix}one.png`);
    fireEvent.error(screen.getByRole("img"));
    expect(screen.getByRole("button", { name: "Retry image" })).toBeInTheDocument();

    view.rerender(<ToolCallBody item={item(`${prefix}two.png`)} />);
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load remote image" }));
    fireEvent.click(screen.getByRole("button", { name: "Load image" }));
    expect(screen.getByRole("img")).toHaveAttribute("src", `${prefix}two.png`);
    expect(screen.queryByRole("button", { name: "Retry image" })).not.toBeInTheDocument();
  });

  it("closes the lightbox when its image URL changes", async () => {
    const prefix = "https://private.example.test/very-long-screenshot-name-";
    const item = (url: string) => makeTool({ result_content: [
      { type: "image_url", image_url: { url } },
    ] });
    const view = render(<ToolCallBody item={item(`${prefix}one.png`)} />);
    fireEvent.click(screen.getByRole("button", { name: "Load remote image" }));
    fireEvent.click(screen.getByRole("button", { name: "Load image" }));
    fireEvent.click(screen.getByRole("button", { name: "Open image" }));
    expect(screen.getByRole("dialog", { name: "Tool result image" })).toBeInTheDocument();

    view.rerender(<ToolCallBody item={item(`${prefix}two.png`)} />);
    expect(screen.queryByRole("dialog", { name: "Tool result image" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Load remote image" }));
    fireEvent.click(screen.getByRole("button", { name: "Load image" }));
    await waitFor(() => expect(screen.getByRole("button", { name: "Open image" })).toHaveFocus());
    expect(screen.queryByRole("dialog", { name: "Tool result image" })).not.toBeInTheDocument();
  });

  it("renders a valid image block as a thumbnail without dumping its base64 payload", () => {
    render(
      <ToolCallBody
        item={makeTool({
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
        })}
      />,
    );

    expect(screen.getByRole("img")).toHaveAttribute(
      "src",
      "data:image/png;base64,AAAA",
    );
    expect(screen.queryByText(/AAAA/)).not.toBeInTheDocument();
  });

  it("keeps a rejected non-image block visible in a specialised tool body", () => {
    render(
      <ToolCallBody
        item={makeTool({
          result_content: [
            {
              type: "image",
              source: {
                type: "base64",
                media_type: "application/pdf",
                data: "document-data",
              },
            },
          ],
        })}
      />,
    );

    expect(screen.getByText(/application\/pdf/)).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });

  it("keeps a rejected unsafe URL visible in the generic fallback", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "MysteryTool",
          result_content: [
            {
              type: "image_url",
              image_url: { url: "javascript:alert(1)" },
            },
          ],
        })}
      />,
    );

    expect(screen.getByText(/javascript:alert\(1\)/)).toBeInTheDocument();
    expect(screen.queryByRole("img")).not.toBeInTheDocument();
  });
});

describe("Codex native items", () => {
  const commandInput = {
    type: "commandExecution",
    id: "exec-1",
    command: "/usr/bin/bash -lc 'npm test -- src/a.test.ts'",
    cwd: "/repo",
    aggregatedOutput: null,
    exitCode: null,
    status: "inProgress",
  };

  it("renders a command like Bash, from a stdout result", () => {
    const { container } = render(
      <ToolCallBody
        item={makeTool({ tool_name: "commandExecution", input: commandInput, result_content: "Tests 3 passed" })}
      />,
      { wrapper: TooltipProvider },
    );
    expect(screen.getByText("npm test -- src/a.test.ts")).toBeInTheDocument();
    expect(screen.getByText("Tests 3 passed")).toBeInTheDocument();
    expect(container.textContent).not.toContain("/usr/bin/bash");
    expect(container.textContent).not.toContain("exec-1");
  });

  it("reads output and exit code from a retained envelope result", () => {
    const { container } = render(
      <ToolCallBody
        item={makeTool({
          tool_name: "commandExecution",
          input: commandInput,
          status: "error",
          result_content: { ...commandInput, aggregatedOutput: "1 failed", exitCode: 2, status: "failed" },
        })}
      />,
      { wrapper: TooltipProvider },
    );
    expect(screen.getByText("1 failed")).toBeInTheDocument();
    expect(screen.getByLabelText("Exit code 2")).toBeInTheDocument();
    expect(container.textContent).not.toContain("aggregatedOutput");
  });

  it("renders each changed file as a diff", () => {
    render(
      <ToolCallBody
        item={makeTool({
          tool_name: "fileChange",
          input: {
            type: "fileChange",
            id: "call-1",
            changes: [
              { path: "/repo/src/a.ts", kind: { type: "update", move_path: null }, diff: "@@ -1,1 +1,1 @@\n-const a = 1;\n+const a = 2;\n" },
              { path: "/repo/src/new.ts", kind: { type: "add" }, diff: "export const b = 3;\n" },
            ],
          },
          result_content: { type: "fileChange", id: "call-1", status: "completed", changes: [] },
        })}
      />,
      { wrapper: TooltipProvider },
    );
    expect(screen.getByText("/repo/src/a.ts")).toBeInTheDocument();
    expect(screen.getByText("/repo/src/new.ts")).toBeInTheDocument();
    expect(screen.getByText("const a = 1;")).toBeInTheDocument();
    expect(screen.getByText("const a = 2;")).toBeInTheDocument();
    expect(screen.getByText("export const b = 3;")).toBeInTheDocument();
    expect(screen.queryByText(/"changes"/)).not.toBeInTheDocument();
  });

  it("counts whole-file adds and deletes line for line, LF or CRLF", () => {
    const counts = (kind: "add" | "delete", diff: string) => {
      cleanup();
      const { container } = render(
        <ToolCallBody
          item={makeTool({
            tool_name: "fileChange",
            input: { type: "fileChange", id: "c", changes: [{ path: "/repo/f.txt", kind: { type: kind }, diff }] },
          })}
        />,
        { wrapper: TooltipProvider },
      );
      const rows = container.querySelectorAll(kind === "add" ? ".bg-ok-soft.flex" : ".bg-bad-soft.flex");
      const header = container.querySelector(".font-mono.text-label")?.textContent ?? "";
      return { rows: rows.length, header };
    };
    expect(counts("add", "\n")).toEqual({ rows: 1, header: "+1 −0" });
    expect(counts("add", "\r\n")).toEqual({ rows: 1, header: "+1 −0" });
    expect(counts("add", "a\r\nb\r\n")).toEqual({ rows: 2, header: "+2 −0" });
    expect(counts("add", "a\nb")).toEqual({ rows: 2, header: "+2 −0" });
    expect(counts("delete", "\n")).toEqual({ rows: 1, header: "+0 −1" });
    expect(counts("delete", "x\r\n\r\n")).toEqual({ rows: 2, header: "+0 −2" });
    expect(screen.queryByText(/\r/)).not.toBeInTheDocument();
  });

  it("shows an MCP call's arguments and result text, not its envelope", () => {
    const input = {
      type: "mcpToolCall",
      id: "call_secret_id",
      server: "docs",
      tool: "search",
      arguments: { query: "retry policy" },
      result: null,
      error: null,
      status: "inProgress",
    };
    const { container } = render(
      <ToolCallBody
        item={makeTool({
          tool_name: "mcpToolCall",
          input,
          result_content: {
            ...input,
            status: "completed",
            result: { content: [{ type: "text", text: "3 matches in guide.md" }], structuredContent: null },
          },
        })}
      />,
    );
    expect(screen.getByText(/retry policy/)).toBeInTheDocument();
    expect(screen.getByText("3 matches in guide.md")).toBeInTheDocument();
    expect(container.textContent).not.toContain("call_secret_id");
  });

  it("shows a dynamic call's error-free text output and keeps unknown blocks visible", () => {
    const input = {
      type: "dynamicToolCall",
      id: "exec-dyn",
      tool: "codemux_mcp__codemux__browser_click",
      arguments: { selector: "#save" },
      contentItems: null,
      status: "inProgress",
    };
    const { container } = render(
      <ToolCallBody
        item={makeTool({
          tool_name: "dynamicToolCall",
          input,
          result_content: {
            ...input,
            status: "completed",
            contentItems: [
              { type: "inputText", text: "Clicked #save" },
              { type: "futureBlock", payload: "kept" },
              { type: "futureBlock", text: "Summary", payload: { critical: "details" } },
            ],
          },
        })}
      />,
    );
    expect(screen.getByText(/Clicked #save/)).toBeInTheDocument();
    expect(container.textContent).toContain("futureBlock");
    expect(container.textContent).toContain("critical");
    expect(container.textContent).not.toContain("exec-dyn");
  });
});
