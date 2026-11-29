// @vitest-environment jsdom
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Globe } from "lucide-react";

import { TooltipProvider } from "@/components/ui/tooltip";

import { PaneTabStrip, type DeckTab } from "./pane-tab-strip";

const TABS: DeckTab[] = [
  { id: "files", label: "Files", testId: "files-tab" },
  {
    id: "changes",
    label: "Changes",
    testId: "changes-tab",
    badge: 4,
  },
  {
    id: "doc:/p/README.md",
    label: "README.md",
    testId: "doc-tab",
  },
];

/** Enough extra tabs that the run overflows. */
const EXTRA_TABS: DeckTab[] = Array.from({ length: 20 }, (_, i) => ({
  id: `doc:/p/extra-${i}.md`,
  label: `extra-${i}.md`,
}));

function renderStrip(
  overrides: Partial<React.ComponentProps<typeof PaneTabStrip>> = {},
) {
  const onSelect = vi.fn();
  const onClose = vi.fn();
  const onReorder = vi.fn();
  const utils = render(
    <TooltipProvider>
      <PaneTabStrip
        tabs={TABS}
        activeTab="files"
        onSelect={onSelect}
        onClose={onClose}
        onCloseMany={() => {}}
        onReorder={onReorder}
        surfaces={[]}
        onOpenFile={() => {}}
        openFileKeys=""
        inTitlebar
        onToggleExpand={() => {}}
        expanded={false}
        onCollapsePanel={() => {}}
        {...overrides}
      />
    </TooltipProvider>,
  );
  const chip = (id: string) =>
    utils.container.querySelector(
      `[data-tab-id="${CSS.escape(id)}"]`,
    ) as HTMLElement;
  // Lay the three chips out left-to-right in 100px slots so the drop index
  // has something to measure against.
  TABS.forEach((tab, i) => stubRect(chip(tab.id), i * 100, 100));
  return { ...utils, onSelect, onClose, onReorder, chip };
}

function stubRect(el: HTMLElement, left: number, width: number) {
  Object.defineProperty(el, "getBoundingClientRect", {
    value: () =>
      ({
        left,
        right: left + width,
        width,
        top: 0,
        bottom: 26,
        height: 26,
        x: left,
        y: 0,
        toJSON() {},
      }) as DOMRect,
    configurable: true,
  });
}

/**
 * jsdom has no layout. Report widths per test id: `scrollWidth` for the
 * scroller and the tab content, `clientWidth` for the scroller and header.
 */
function stubLayout(widths: {
  header: number;
  tabs: number;
  scroller: number;
}) {
  const testId = (el: HTMLElement) => el.dataset?.testid;
  const proto = HTMLElement.prototype;
  const original = {
    scrollWidth: Object.getOwnPropertyDescriptor(
      Element.prototype,
      "scrollWidth",
    )!,
    clientWidth: Object.getOwnPropertyDescriptor(
      Element.prototype,
      "clientWidth",
    )!,
  };
  Object.defineProperty(proto, "scrollWidth", {
    configurable: true,
    get() {
      const id = testId(this);
      return id === "right-panel-tabs-scroll" ||
        id === "right-panel-tabs-content"
        ? widths.tabs
        : 0;
    },
  });
  Object.defineProperty(proto, "clientWidth", {
    configurable: true,
    get() {
      const id = testId(this);
      if (id === "right-panel-tabs-scroll") return widths.scroller;
      if (id === "right-panel-tabs-header") return widths.header;
      return 0;
    },
  });
  return () => {
    delete (proto as unknown as Record<string, unknown>).scrollWidth;
    delete (proto as unknown as Record<string, unknown>).clientWidth;
    Object.defineProperty(
      Element.prototype,
      "scrollWidth",
      original.scrollWidth,
    );
    Object.defineProperty(
      Element.prototype,
      "clientWidth",
      original.clientWidth,
    );
  };
}

afterEach(cleanup);

describe("PaneTabStrip — drag-to-reorder", () => {
  it("selects on a plain click and never reorders", () => {
    const { chip, onSelect, onReorder } = renderStrip();
    fireEvent.pointerDown(chip("changes"), {
      pointerId: 1,
      button: 0,
      clientX: 150,
      clientY: 14,
    });
    fireEvent.pointerUp(document, {
      pointerId: 1,
      button: 0,
      clientX: 150,
      clientY: 14,
    });
    fireEvent.click(screen.getByText("Changes"));
    expect(onSelect).toHaveBeenCalledWith("changes");
    expect(onReorder).not.toHaveBeenCalled();
  });

  it("reports the new order once the drag threshold is crossed and dropped", () => {
    const { chip, onReorder } = renderStrip();
    fireEvent.pointerDown(chip("files"), {
      pointerId: 1,
      button: 0,
      clientX: 50,
      clientY: 14,
    });
    // Past the 5px threshold and past the last chip's midpoint (250), so
    // the tab lands at the end of the strip.
    fireEvent.pointerMove(document, {
      pointerId: 1,
      clientX: 260,
      clientY: 14,
    });
    expect(screen.getByTestId("tab-drop-indicator")).toBeInTheDocument();
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 260, clientY: 14 });
    expect(onReorder).toHaveBeenCalledWith([
      "changes",
      "doc:/p/README.md",
      "files",
    ]);
  });

  it("swallows the click a real drag leaves behind", () => {
    const { chip, onSelect } = renderStrip();
    fireEvent.pointerDown(chip("changes"), {
      pointerId: 1,
      button: 0,
      clientX: 150,
      clientY: 14,
    });
    fireEvent.pointerMove(document, {
      pointerId: 1,
      clientX: 260,
      clientY: 14,
    });
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 260, clientY: 14 });
    fireEvent.click(screen.getByText("Changes"));
    expect(onSelect).not.toHaveBeenCalled();
  });

  it("never starts a drag from the close button, which still closes", () => {
    const { onClose, onReorder } = renderStrip();
    const close = screen.getByLabelText("Close Files");
    fireEvent.pointerDown(close, {
      pointerId: 1,
      button: 0,
      clientX: 90,
      clientY: 14,
    });
    fireEvent.pointerMove(document, {
      pointerId: 1,
      clientX: 260,
      clientY: 14,
    });
    fireEvent.pointerUp(document, { pointerId: 1, clientX: 260, clientY: 14 });
    fireEvent.click(close);
    expect(onReorder).not.toHaveBeenCalled();
    expect(onClose).toHaveBeenCalledWith("files");
  });

  it("keeps the close button off the label, and inert until it shows", () => {
    renderStrip();
    const close = screen.getByLabelText("Close Files");
    const label = close.previousElementSibling as HTMLElement;
    // The label reserves the close button's width instead of sitting under it.
    expect(label.className).toMatch(/(^|\s)pr-6(\s|$)/);
    expect(close.className).toMatch(/(^|\s)pointer-events-none(\s|$)/);
    expect(close.className).toContain("group-hover/tab:pointer-events-auto");
    expect(close.className).toContain("focus-visible:pointer-events-auto");
    expect(close.className).toContain("pointer-coarse:pointer-events-auto");
  });

  it("closes on middle-click", () => {
    const { chip, onClose } = renderStrip();
    chip("changes").dispatchEvent(
      new MouseEvent("auxclick", {
        button: 1,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onClose).toHaveBeenCalledWith("changes");
  });
});

describe("PaneTabStrip — overflow", () => {
  it("pans with a vertical wheel once the tabs overflow", () => {
    renderStrip();
    const scroller = screen.getByTestId("right-panel-tabs-scroll");
    Object.defineProperty(scroller, "scrollWidth", {
      value: 800,
      configurable: true,
    });
    Object.defineProperty(scroller, "clientWidth", {
      value: 400,
      configurable: true,
    });
    Object.defineProperty(scroller, "scrollLeft", {
      value: 0,
      writable: true,
      configurable: true,
    });
    fireEvent.wheel(scroller, { deltaY: 120 });
    expect(scroller.scrollLeft).toBe(120);
  });

  // Tabs are plain text: a row too narrow for them scrolls and lists them,
  // it never drops a label.
  it("keeps every label and close button when the row overflows", () => {
    const restore = stubLayout({ header: 600, tabs: 700, scroller: 100 });
    try {
      renderStrip();
      for (const label of ["Files", "Changes", "README.md"]) {
        expect(screen.getByText(label)).toBeInTheDocument();
        expect(screen.getByLabelText(`Close ${label}`)).toBeInTheDocument();
      }
    } finally {
      restore();
    }
  });

  it("marks the selected tab with the soft fill and weight, the rest muted", () => {
    renderStrip({ activeTab: "changes" });
    const active = screen.getByTestId("changes-tab");
    expect(active).toHaveAttribute("data-state", "active");
    expect(active).toHaveClass("bg-sel", "font-semibold", "text-foreground");
    expect(screen.getByRole("button", { name: /^Changes/, pressed: true })).toBeInTheDocument();
    const inactive = screen.getByTestId("files-tab");
    expect(inactive).toHaveClass("text-muted-foreground");
    expect(inactive).not.toHaveClass("bg-sel");
  });

  // A count the user has to deal with reads the same whether or not its
  // pane is in front — otherwise a failure dims itself the moment you look
  // at another pane.
  it.each(["files", "changes"] as const)(
    "draws an attention badge as Needs you with its symbol (active: %s)",
    (activeTab) => {
      renderStrip({
        activeTab,
        tabs: TABS.map((tab) =>
          tab.id === "changes"
            ? { ...tab, badge: 2, badgeTone: "attention" as const }
            : tab,
        ),
      });
      const badge = screen.getByText("2");
      expect(badge).toHaveClass("text-needs-you");
      expect(
        badge.querySelector('[data-slot="status-symbol"][data-status-kind="needs-you"]'),
      ).not.toBeNull();
    },
  );

  // A badge can be a count plus a status symbol (Review); the two sit in
  // one row instead of stacking out of the chip.
  it("lays a badge's count and symbol out in a row, in quiet ink", () => {
    renderStrip();
    expect(screen.getByText("4")).toHaveClass(
      "inline-flex",
      "items-center",
      "text-subtle-foreground",
    );
  });

  describe("tab list while tabs are out of view", () => {
    const listRow = (list: HTMLElement, label: string) =>
      within(list).getByText(label).closest("button") as HTMLButtonElement;

    it("shows no Open tabs button while the tabs fit", () => {
      const restore = stubLayout({ header: 2000, tabs: 300, scroller: 300 });
      try {
        renderStrip();
        expect(screen.queryByLabelText("Open tabs")).toBeNull();
      } finally {
        restore();
      }
    });

    it("lists every open tab and selects a hidden one", async () => {
      const restore = stubLayout({ header: 600, tabs: 700, scroller: 100 });
      try {
        const { onSelect } = renderStrip();
        fireEvent.click(screen.getByLabelText("Open tabs"));
        const popover = await screen.findByTestId(
          "right-panel-tabs-overflow-popover",
        );
        const list = within(popover).getByRole("group", { name: "Open tabs" });
        expect(
          within(list)
            .getAllByRole("button")
            .map((row) => row.textContent),
        ).toEqual(["Files", "Changes4", "README.md"]);
        expect(listRow(list, "Files")).toHaveAttribute("aria-current", "true");

        fireEvent.click(listRow(list, "README.md"));
        expect(onSelect).toHaveBeenCalledWith("doc:/p/README.md");
        expect(
          screen.queryByTestId("right-panel-tabs-overflow-popover"),
        ).toBeNull();
      } finally {
        restore();
      }
    });

    // In GUI chrome the titlebar cluster leaves a narrow panel's band too
    // little room to scroll: the active tab would be the clipped one. The
    // active tab and the chevron become one button, which also carries the
    // `+` entries the row no longer has room for.
    describe("a row too narrow for the active tab", () => {
      it("shows the active tab as one button that lists the tabs and the + entries", async () => {
        const restore = stubLayout({ header: 300, tabs: 300, scroller: 100 });
        try {
          const onOpen = vi.fn();
          const onOpenFile = vi.fn();
          const { onSelect } = renderStrip({
            activeTab: "changes",
            surfaces: [
              {
                id: "browser",
                label: "Browser",
                description: "Open a local app or URL beside the chat.",
                icon: Globe,
                onOpen,
              },
            ],
            onOpenFile,
            openFileKeys: "Ctrl+Shift+P",
          });
          const header = screen.getByTestId("right-panel-tabs-header");
          expect(header).toHaveAttribute("data-collapsed", "true");
          // The run stays laid out for measuring, but out of view and out of
          // the accessibility tree; the + is folded into the button's list.
          expect(screen.getByTestId("right-panel-tabs-scroll")).toHaveAttribute(
            "aria-hidden",
            "true",
          );
          expect(screen.queryByTestId("right-panel-add-pane")).toBeNull();
          expect(screen.queryByTestId("right-panel-tabs-overflow")).toBeNull();

          const trigger = screen.getByTestId("right-panel-tabs-collapsed");
          expect(trigger).toHaveAccessibleName("Changes (current tab). Open tabs");
          expect(trigger).toHaveTextContent("Changes4");

          fireEvent.click(trigger);
          const popover = await screen.findByTestId(
            "right-panel-tabs-overflow-popover",
          );
          const list = within(popover).getByRole("group", { name: "Open tabs" });
          expect(listRow(list, "Changes")).toHaveAttribute("aria-current", "true");
          const panes = within(popover).getByRole("group", { name: "Open pane" });
          expect(panes).toHaveTextContent("Browser");
          expect(panes).toHaveTextContent("Open file…");
          expect(panes).toHaveTextContent("Ctrl+Shift+P");

          fireEvent.click(listRow(list, "README.md"));
          expect(onSelect).toHaveBeenCalledWith("doc:/p/README.md");

          fireEvent.click(screen.getByTestId("right-panel-tabs-collapsed"));
          const again = await screen.findByTestId("right-panel-tabs-overflow-popover");
          fireEvent.click(within(again).getByText("Browser"));
          expect(onOpen).toHaveBeenCalledTimes(1);
          fireEvent.click(screen.getByTestId("right-panel-tabs-collapsed"));
          const third = await screen.findByTestId("right-panel-tabs-overflow-popover");
          fireEvent.click(within(third).getByText("Open file…"));
          expect(onOpenFile).toHaveBeenCalledTimes(1);
        } finally {
          restore();
        }
      });

      it("keeps the active tab's close actions on the button", async () => {
        const restore = stubLayout({ header: 300, tabs: 300, scroller: 100 });
        try {
          const { onClose } = renderStrip({ activeTab: "changes" });
          const trigger = screen.getByTestId("right-panel-tabs-collapsed");
          fireEvent(trigger, new MouseEvent("auxclick", { bubbles: true, button: 1 }));
          expect(onClose).toHaveBeenCalledWith("changes");
        } finally {
          restore();
        }
      });

      it("stays a row of tabs while the active one fits beside the chevron", () => {
        const restore = stubLayout({ header: 600, tabs: 700, scroller: 100 });
        try {
          renderStrip({ activeTab: "changes" });
          expect(screen.getByTestId("right-panel-tabs-header")).not.toHaveAttribute(
            "data-collapsed",
          );
          expect(screen.getByTestId("right-panel-tabs-scroll")).not.toHaveAttribute(
            "aria-hidden",
          );
          expect(screen.getByLabelText("Open tabs")).toBeInTheDocument();
          expect(screen.getByTestId("right-panel-add-pane")).toBeInTheDocument();
        } finally {
          restore();
        }
      });
    });

    it("starts keyboard navigation from the active tab when it is not first", async () => {
      const restore = stubLayout({ header: 600, tabs: 2500, scroller: 400 });
      try {
        const user = userEvent.setup();
        const { onSelect } = renderStrip({
          tabs: [...EXTRA_TABS, ...TABS],
          activeTab: "doc:/p/README.md",
        });
        screen.getByLabelText("Open tabs").focus();
        await user.keyboard("{Enter}");
        const popover = await screen.findByTestId(
          "right-panel-tabs-overflow-popover",
        );
        const list = within(popover).getByRole("group", { name: "Open tabs" });
        expect(listRow(list, "README.md")).toHaveFocus();
        await user.keyboard("{ArrowUp}");
        expect(listRow(list, "Changes")).toHaveFocus();
        await user.keyboard("{Home}");
        expect(listRow(list, "extra-0.md")).toHaveFocus();
        await user.keyboard("{End}");
        expect(listRow(list, "README.md")).toHaveFocus();
        await user.keyboard("{ArrowUp}{Enter}");
        expect(onSelect).toHaveBeenCalledWith("changes");
        expect(screen.queryByTestId("right-panel-tabs-overflow-popover")).toBeNull();
      } finally {
        restore();
      }
    });

    // Picking the tab that is already active must still bring it back into
    // view — the user may have panned it behind the fade.
    it("scrolls a picked tab into view even when it is already active", async () => {
      const restore = stubLayout({ header: 600, tabs: 2500, scroller: 400 });
      const scrollIntoView = vi.fn();
      Object.defineProperty(Element.prototype, "scrollIntoView", {
        value: scrollIntoView,
        configurable: true,
      });
      try {
        const { chip } = renderStrip({ tabs: [...EXTRA_TABS, ...TABS] });
        scrollIntoView.mockClear();
        fireEvent.click(screen.getByLabelText("Open tabs"));
        const popover = await screen.findByTestId(
          "right-panel-tabs-overflow-popover",
        );
        fireEvent.click(
          listRow(within(popover).getByRole("group"), "Files"),
        );
        expect(scrollIntoView).toHaveBeenCalled();
        expect(scrollIntoView.mock.contexts).toContain(chip("files"));
      } finally {
        delete (Element.prototype as { scrollIntoView?: unknown })
          .scrollIntoView;
        restore();
      }
    });
  });

  it("fades the clipped edge on overflow", () => {
    const restore = stubLayout({ header: 2000, tabs: 800, scroller: 400 });
    try {
      renderStrip();
      const scroller = screen.getByTestId("right-panel-tabs-scroll");
      // Content is clipped on the right, so that edge fades.
      expect(scroller.style.maskImage).toMatch(/transparent\)$/);
      expect(scroller.style.maskImage).toMatch(
        /^linear-gradient\(to right, black,/,
      );
    } finally {
      restore();
    }
  });

  // The row never wraps into a second row, narrow or not: the tabs scroll
  // and the "+" stays in the same row beside them.
  it.each([
    ["narrow", true, 360],
    ["wide", true, 900],
    ["legacy chrome", false, 200],
  ])("keeps one row in a %s panel", (_name, inTitlebar, header) => {
    const restore = stubLayout({ header, tabs: 300, scroller: 100 });
    try {
      renderStrip({ inTitlebar });
      const row = screen.getByTestId("right-panel-tabs-header");
      expect(row).not.toHaveAttribute("data-stacked");
      for (const node of [
        screen.getByTestId("right-panel-tabs-scroll"),
        screen.getByTestId("right-panel-add-pane"),
      ]) {
        expect(row).toContainElement(node);
      }
      // Legacy chrome keeps the panel's own controls in the row.
      expect(screen.queryByLabelText("Close panel") != null).toBe(!inTitlebar);
    } finally {
      restore();
    }
  });

  // The close button sits over the tab's trailing edge, so it never pushes
  // the label or the neighbours when it appears.
  it("puts the close affordance after the label, over the tab's trailing edge", () => {
    renderStrip();
    const close = screen.getByLabelText("Close Changes");
    const label = screen.getByText("Changes");
    expect(
      label.compareDocumentPosition(close) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
    expect(close).toHaveClass("absolute");
  });
});
