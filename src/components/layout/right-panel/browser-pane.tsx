/**
 * The right-panel deck's `browser` pane.
 *
 * This is not an embedded copy of the browser — it is *the* browser. The
 * workspace has exactly one agent browser session (`AgentBrowserSession`,
 * keyed by workspace and named `cli_session_name`), and every
 * `codemux browser …` CLI call and MCP tool resolves to it. Mounting
 * `BrowserPane` against that name here means the pane the user drives and
 * the Chromium the agent drives are the same daemon on the same port, with
 * the same cookies and the same page.
 *
 * That works because `BrowserPane` is position-independent: it is a
 * `<canvas>` fed by a WebSocket screencast, not a native webview welded to
 * a slot in the pane tree. `BrowserPeekOverlay` already mounts one outside
 * the pane tree; this is the same trick with a permanent home.
 *
 * Docking/undocking is owned by `right-panel.tsx` — see
 * `dock_browser_in_right_panel` in `src-tauri/src/commands/browser.rs`.
 */
import { ArrowLeft, ArrowRight, RotateCw } from "lucide-react";

import { BrowserPane } from "@/components/browser/BrowserPane";
import { Button } from "@/components/ui/button";
import { runBrowserNav } from "@/components/browser/browser-nav";
import type { AgentBrowserSession } from "@/tauri/types";

import { PaneActionButton } from "./pane-actions";

export function BrowserPaneActions({ sessionName }: { sessionName: string }) {
  return (
    <>
      <PaneActionButton
        label="Back"
        icon={ArrowLeft}
        testId="browser-pane-back"
        onClick={() => runBrowserNav(sessionName, "back").catch(console.error)}
      />
      <PaneActionButton
        label="Forward"
        icon={ArrowRight}
        testId="browser-pane-forward"
        onClick={() =>
          runBrowserNav(sessionName, "forward").catch(console.error)
        }
      />
      <PaneActionButton
        label="Reload"
        icon={RotateCw}
        testId="browser-pane-reload"
        onClick={() => runBrowserNav(sessionName, "reload").catch(console.error)}
      />
    </>
  );
}

export function RightPanelBrowserPane({
  session,
  workspaceId,
  mobile,
  error,
  onRetry,
}: {
  session: AgentBrowserSession | null;
  workspaceId: string;
  mobile: boolean;
  error: string | null;
  onRetry: () => void;
}) {
  if (!session) {
    if (error) {
      return (
        <div data-browser-pane role="alert" className="flex h-full flex-col items-center gap-3 overflow-auto px-6 py-4 text-center text-body-sm">
          <strong className="mt-auto">Couldn't open the browser</strong>
          <p className="wrap-anywhere text-muted-foreground">{error}</p>
          <Button className="mb-auto" variant="outline" onClick={onRetry}>Retry</Button>
        </div>
      );
    }
    return (
      <div
        data-testid="browser-pane-connecting"
        className="flex h-full items-center justify-center px-6 text-center text-body-sm text-muted-foreground"
      >
        Starting browser…
      </div>
    );
  }
  return (
    <div className="h-full" data-testid="right-panel-browser-pane">
      <BrowserPane
        browserId={session.cli_session_name}
        workspaceId={workspaceId}
        focused
        visible
        hideToolbar={!mobile}
      />
    </div>
  );
}
