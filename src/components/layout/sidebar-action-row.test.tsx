/// <reference types="@testing-library/jest-dom/vitest" />
import { beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render } from "@testing-library/react";
import { TooltipProvider } from "@/components/ui/tooltip";
import { SidebarProvider } from "@/components/ui/sidebar";

// shadcn SidebarProvider uses useIsMobile → window.matchMedia, which
// jsdom doesn't implement. Stub a minimal shape so the effect runs.
if (typeof window !== "undefined" && !window.matchMedia) {
  Object.defineProperty(window, "matchMedia", {
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      onchange: null,
      addListener: () => {},
      removeListener: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => false,
    }),
  });
}

const setShowDialogMock = vi.fn();
const setShowCommandPaletteMock = vi.fn();
const openProjectMock = vi.fn();
let enableAgentChatFlag = false;
let enableLazyFlag = false;

vi.mock("@/stores/ui-store", () => ({
  useUIStore: vi.fn((selector) => {
    const state = {
      showNewWorkspaceDialog: false,
      setShowNewWorkspaceDialog: setShowDialogMock,
      setShowCommandPalette: setShowCommandPaletteMock,
    };
    return selector(state);
  }),
}));

vi.mock("@/stores/feature-flags", () => ({
  useFeatureFlags: vi.fn((selector) => {
    const state = {
      enableAgentChat: enableAgentChatFlag,
      enableLazyWorkspaceCreation: enableLazyFlag,
      loaded: true,
    };
    return selector(state);
  }),
}));

vi.mock("@/hooks/use-project-actions", () => ({
  useProjectActions: () => ({
    openProject: openProjectMock,
  }),
}));

import { SidebarActionRow, SidebarHeaderActions } from "./sidebar-action-row";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { useDraftComposerFocusStore } from "@/stores/draft-composer-focus-store";

/** Expanded renders `SidebarHeaderActions` too: Search + New agent live in
 *  the inbox's header row. `collapsed` renders the icon-rail variant. */
function renderRow(collapsed = false) {
  const utils = render(
    <TooltipProvider>
      <SidebarProvider defaultOpen={!collapsed}>
        <SidebarActionRow />
        {!collapsed && <SidebarHeaderActions />}
      </SidebarProvider>
    </TooltipProvider>,
  );
  const newAgent = utils.container.querySelector(
    'button[aria-label="New agent"]',
  ) as HTMLElement;
  const search = utils.container.querySelector(
    'button[aria-label="Search"]',
  ) as HTMLElement;
  return { ...utils, newAgent, search };
}

beforeEach(() => {
  cleanup();
  vi.clearAllMocks();
  enableAgentChatFlag = false;
  enableLazyFlag = false;
  useChatDraftStore.setState({
    draftsById: {},
    activeHomeDraftId: null,
    projectDraftIdByPath: {},
    activeDraftId: null,
  });
});

describe("SidebarActionRow — New agent button", () => {
  // Home singleton retired: without lazy creation every press opens the
  // dialog, and Shift always does regardless of the lazy flag.
  it.each([
    { agentChat: false, lazy: false, shiftKey: false },
    { agentChat: false, lazy: false, shiftKey: true },
    { agentChat: true, lazy: false, shiftKey: false },
    { agentChat: true, lazy: true, shiftKey: true },
  ])("opens NewWorkspaceDialog (agent_chat=$agentChat lazy=$lazy shift=$shiftKey)", ({ agentChat, lazy, shiftKey }) => {
    enableAgentChatFlag = agentChat;
    enableLazyFlag = lazy;
    const { newAgent } = renderRow();
    fireEvent.click(newAgent, { shiftKey });
    expect(setShowDialogMock).toHaveBeenCalledWith(true);
    expect(useChatDraftStore.getState().activeDraftId).toBeNull();
  });

  describe("lazy workspace creation", () => {
    beforeEach(() => {
      enableAgentChatFlag = true;
      enableLazyFlag = true;
    });

    it("plain click creates a home draft once, reuses it on a second click, no dialog", () => {
      const { newAgent } = renderRow();
      fireEvent.click(newAgent);

      const state = useChatDraftStore.getState();
      expect(state.activeHomeDraftId).not.toBeNull();
      expect(state.activeDraftId).toBe(state.activeHomeDraftId);
      expect(state.draftsById[state.activeHomeDraftId!].target).toEqual({ kind: "home" });
      expect(setShowDialogMock).not.toHaveBeenCalled();

      fireEvent.click(newAgent);
      expect(useChatDraftStore.getState().activeHomeDraftId).toBe(state.activeHomeDraftId);
      expect(Object.keys(useChatDraftStore.getState().draftsById)).toHaveLength(1);
    });

    // The remote web client is served over plain http — an insecure
    // context, where `crypto.randomUUID` is simply absent. Minting the
    // draft id used to throw inside this click handler, so the button
    // did nothing at all.
    it("opens a Home draft even when crypto.randomUUID is unavailable (insecure context)", () => {
      const original = Object.getOwnPropertyDescriptor(
        globalThis.crypto,
        "randomUUID",
      );
      Object.defineProperty(globalThis.crypto, "randomUUID", {
        configurable: true,
        writable: true,
        value: undefined,
      });
      try {
        const { newAgent } = renderRow();
        fireEvent.click(newAgent);

        const state = useChatDraftStore.getState();
        expect(state.activeDraftId).not.toBeNull();
        expect(state.activeDraftId).toBe(state.activeHomeDraftId);
        expect(setShowDialogMock).not.toHaveBeenCalled();
      } finally {
        if (original) {
          Object.defineProperty(globalThis.crypto, "randomUUID", original);
        } else {
          delete (globalThis.crypto as { randomUUID?: unknown }).randomUUID;
        }
      }
    });

    // A repeat press lands on the draft already on screen, so the only
    // visible response is the caret moving into its composer.
    it("asks for composer focus on every press, including a repeat", () => {
      useDraftComposerFocusStore.setState({ request: null });
      const { newAgent } = renderRow();
      fireEvent.click(newAgent);
      const draftId = useChatDraftStore.getState().activeDraftId;
      const first = useDraftComposerFocusStore.getState().request;
      expect(first?.draftId).toBe(draftId);

      useDraftComposerFocusStore.getState().clear();
      fireEvent.click(newAgent);
      const second = useDraftComposerFocusStore.getState().request;
      expect(second?.draftId).toBe(draftId);
      expect(second?.nonce).not.toBe(first?.nonce);
    });
  });
});

describe.each([
  { label: "expanded", collapsed: false },
  { label: "collapsed icon rail", collapsed: true },
])("SidebarActionRow — $label", ({ collapsed }) => {
  it("Search opens the command palette and New agent still creates a workspace", () => {
    const { search, newAgent } = renderRow(collapsed);
    fireEvent.click(search);
    expect(setShowCommandPaletteMock).toHaveBeenCalledWith(true);
    fireEvent.click(newAgent);
    expect(setShowDialogMock).toHaveBeenCalledWith(true);
  });
});

describe("SidebarActionRow — collapsed icon rail", () => {
  it("drops the retired Add repository / Automations / Workspaces buttons", () => {
    const { container } = renderRow(true);
    for (const label of ["Add repository", "Automations", "Workspaces"]) {
      expect(container.querySelector(`button[aria-label="${label}"]`)).toBeNull();
    }
  });
});

describe.each([
  { variant: "expanded", collapsed: false, legacy: "pt-3" },
  { variant: "collapsed", collapsed: true, legacy: "pt-2" },
])("SidebarActionRow ($variant) — floating-titlebar clearance", ({ variant, collapsed, legacy }) => {
  // Regression: the clearance shipped ungated, so with the GUI flag off —
  // where `TitleBar` renders the in-flow `h-9` bar and nothing floats over
  // the sidebar — the search row sat under ~32px of dead padding.
  it("keeps the legacy inset while the title bar renders in normal flow", () => {
    const row = renderRow(collapsed).getByTestId(`sidebar-action-row-${variant}`);
    expect(row).toHaveClass(legacy);
    expect(row).not.toHaveClass("pt-11");
  });

  it("reserves the collision zone once the floating titlebar overlays the sidebar", () => {
    enableAgentChatFlag = true;
    enableLazyFlag = true;
    const draft = useChatDraftStore
      .getState()
      .getOrCreateHomeDraft({ lockedToHome: true });
    useChatDraftStore.getState().setActiveDraft(draft.draftId);

    const row = renderRow(collapsed).getByTestId(`sidebar-action-row-${variant}`);
    expect(row).toHaveClass("pt-11");
  });
});
