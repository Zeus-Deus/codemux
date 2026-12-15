import { useEffect } from "react";
import { useMobileNavigationStore } from "@/stores/mobile-navigation-store";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { useChatDraftStore } from "@/stores/chat-draft-store";
import { RIGHT_PANEL_EMPTY, useUIStore, type RightPanelTab } from "@/stores/ui-store";
import { selectUtilityPage } from "@/lib/utility-pages";

/** A detail page returns to its list before the panel returns to chat. */
export function parentTool(panel?: RightPanelTab | null): RightPanelTab | null {
  if (panel?.startsWith("doc:")) return "files";
  if (panel?.startsWith("subagent:")) return "subagents";
  if (panel === "diff") return "changes";
  return null;
}

interface MobilePage {
  back: () => void;
  forward: () => void;
}

function mobilePages() {
  const ui = useUIStore.getState();
  const nav = useMobileNavigationStore.getState();
  const pages: MobilePage[] = [];
  if (!nav.home) {
    const id = selectActiveWorkspaceId(useAppStore.getState());
    const draft = useChatDraftStore.getState().activeDraftId;
    const here = () => selectActiveWorkspaceId(useAppStore.getState()) === id &&
      useChatDraftStore.getState().activeDraftId === draft;
    pages.push({
      back: () => nav.setHome(true),
      forward: () => { if (here()) nav.setHome(false); },
    });
    const panel = id && ui.rightPanelTabs[id];
    if (id && panel && !draft) {
      const parent = parentTool(panel);
      const tool = parent ?? panel;
      pages.push({
        back: () => ui.setRightPanelTab(id, null),
        forward: () => {
          if (!here()) return;
          if (tool === RIGHT_PANEL_EMPTY) ui.openRightPanelPicker(id);
          else if (ui.getRightPanelPanes(id).includes(tool)) ui.setRightPanelTab(id, tool);
        },
      });
      if (parent) {
        pages.push({
          back: () => ui.setRightPanelTab(id, parent),
          forward: () => {
            if (here() && ui.getRightPanelTab(id) === parent && ui.getRightPanelPanes(id).includes(panel)) {
              ui.setRightPanelTab(id, panel);
            }
          },
        });
      }
    }
  }
  const utility = selectUtilityPage(ui);
  if (utility) {
    pages.push({
      // The visible action may first return from a PR detail or check
      // for unsaved work in the automation editor.
      back: () => {
        const button = document.querySelector<HTMLButtonElement>("[data-mobile-page-header] > button");
        if (button) button.click();
        else ui.closeUtilityPages();
      },
      forward: () => {
        switch (utility) {
          case "automations": ui.setShowAutomations(true); break;
          case "devices": ui.setShowDevices(true); break;
          case "pull-requests": ui.setShowPullRequests(true); break;
          case "usage": ui.setShowUsage(true); break;
          default: ui.setShowPluginPage(utility.slice("plugin:".length));
        }
      },
    });
  }
  if (ui.showSettings) {
    pages.push({
      back: () => ui.setShowSettings(false),
      forward: () => ui.setShowSettings(true, ui.settingsSection),
    });
  }
  return pages;
}

// Radix portals are direct children of body. Only watch that level, never
// updates inside a streaming chat. Escape respects the top layer's own veto.
const portals = [
  ':scope > [data-state="open"]:is([role="dialog"], [role="alertdialog"])',
  ':scope > [data-radix-popper-content-wrapper] > [data-state="open"]:is([role="dialog"], [role="menu"], [role="listbox"])',
].join(", ");

function dismissOverlay() {
  document.dispatchEvent(new KeyboardEvent("keydown", { key: "Escape", cancelable: true }));
}

/** Use the browser's own Back gesture. History contains only a depth, never
 * workspace names, paths, drafts, or an actionable URL. An in-app close
 * consumes its entry too, so Back at home still leaves the site normally. */
export function useMobileBack(mobile: boolean) {
  useEffect(() => {
    if (!mobile) return;
    // Ignore entries from an earlier tab load, and reuse ours if a tablet
    // returns from the desktop breakpoint.
    const ownedDepth = (state: unknown): number =>
      state && typeof state === "object" && "codemuxPage" in state &&
      state.codemuxPage === performance.timeOrigin && "codemuxDepth" in state &&
      typeof state.codemuxDepth === "number" ? state.codemuxDepth : 0;
    let depth = ownedDepth(history.state);
    // Keep forward destinations in this tab only. Never replay a dialog,
    // a permission prompt, or a backend activation on a forward gesture.
    const destinations: (MobilePage | undefined)[] = [];
    // Browsers may rate-limit history writes, either by throwing or by
    // ignoring a traversal. Recover on the next action without retrying a
    // blocked write in a loop or preventing the in-app buttons from working.
    let moving: number | undefined;
    const finishMove = () => {
      window.clearTimeout(moving);
      moving = undefined;
    };
    let frame: number | null = null;
    const sync = () => {
      frame = null;
      if (moving !== undefined) return;
      const pages = mobilePages();
      const next = pages.length + document.body.querySelectorAll(portals).length;
      depth = ownedDepth(history.state);
      if (next < depth) {
        moving = window.setTimeout(finishMove, 1000);
        try {
          history.go(next - depth);
        } catch {
          finishMove();
        }
        return;
      }
      while (depth < next) {
        try {
          history.pushState({
            ...history.state,
            codemuxPage: performance.timeOrigin,
            codemuxDepth: depth + 1,
          }, "");
        } catch {
          break;
        }
        if (ownedDepth(history.state) !== depth + 1) break;
        depth++;
        destinations.length = depth;
      }
      for (let i = 0; i < depth; i++) destinations[i] = pages[i];
    };
    const schedule = () => {
      if (frame === null) frame = requestAnimationFrame(sync);
    };
    const onPop = (event: PopStateEvent) => {
      const previous = depth;
      depth = ownedDepth(event.state);
      if (moving === undefined && depth < previous) {
        if (document.body.querySelector(portals)) dismissOverlay();
        else {
          // A history menu can jump over several levels. Stop at a page
          // that handles Back internally, for example an unsaved form.
          let pages = mobilePages();
          while (pages.length > depth) {
            const before = pages.length;
            pages.pop()?.back();
            pages = mobilePages();
            if (pages.length >= before) break;
          }
        }
      } else if (moving === undefined && depth > previous) {
        for (let i = previous; i < depth; i++) destinations[i]?.forward();
      }
      finishMove();
      schedule();
    };
    window.addEventListener("popstate", onPop);
    const observer = new MutationObserver(schedule);
    observer.observe(document.body, { childList: true });
    const offNav = useMobileNavigationStore.subscribe((s, prev) => {
      if (s.home !== prev.home) schedule();
    });
    const offUI = useUIStore.subscribe((s, prev) => {
      if (s.rightPanelTabs !== prev.rightPanelTabs || s.showSettings !== prev.showSettings ||
        s.settingsSection !== prev.settingsSection ||
        selectUtilityPage(s) !== selectUtilityPage(prev)) schedule();
    });
    const offWorkspace = useAppStore.subscribe((s, prev) => {
      const id = selectActiveWorkspaceId(s);
      if (id === selectActiveWorkspaceId(prev)) return;
      if (!id && !useChatDraftStore.getState().activeDraftId) {
        useMobileNavigationStore.getState().setHome(true);
      }
      schedule();
    });
    const offDraft = useChatDraftStore.subscribe((s, prev) => {
      if (s.activeDraftId === prev.activeDraftId) return;
      if (s.activeDraftId) useMobileNavigationStore.getState().setHome(false);
      schedule();
    });
    schedule();
    return () => {
      window.removeEventListener("popstate", onPop);
      observer.disconnect();
      offNav();
      offUI();
      offWorkspace();
      offDraft();
      finishMove();
      if (frame !== null) cancelAnimationFrame(frame);
    };
  }, [mobile]);
}
