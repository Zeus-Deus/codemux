import { useState } from "react";

import { ChevronRight } from "lucide-react";
import { cn } from "@/lib/utils";
import { invoke } from "@tauri-apps/api/core";

import { Switch } from "@/components/ui/switch";
import { SectionHeader } from "./settings-primitives";
import { useFeatureFlags } from "@/stores/feature-flags";
import { toast } from "@/lib/toast";

/**
 * Settings → Agents → Chat interface. Home of the Agent Chat GUI master toggle —
 * formerly the "Beta Features" section, promoted to a regular setting
 * now that the GUI is the default interface.
 *
 * One Switch flips both `enable_agent_chat` and
 * `enable_lazy_workspace_creation` via the `set_agent_chat_enabled`
 * Tauri command (the backend writes both fields under one mutex
 * acquisition). Default is ON; turning it off returns Codemux to the
 * classic terminal-first (CLI) interface. Nothing is lost either way —
 * chat sessions, panes, and layouts are preserved across flips.
 *
 * After the flip the app quits via the `quit_app` Tauri command and
 * the user reopens it manually. We tried auto-restart (detached
 * spawn, setsid, /dev/null stdio, control-socket teardown) but the
 * dev-server WebView path can't survive the cargo runner exiting,
 * and a "dev: rerun manually / prod: auto-restart" split was a
 * landmine. Plain quit is the honest UX: every user — dev or
 * production — sees the same flow, and the next launch is
 * unambiguously a clean boot under the new flag state.
 */
export function InterfaceSection() {
  const enabled = useFeatureFlags((s) => s.enableAgentChat);
  const setAgentChatEnabled = useFeatureFlags((s) => s.setAgentChatEnabled);
  const [showDetails, setShowDetails] = useState(false);
  const [pending, setPending] = useState(false);

  const handleToggle = async (next: boolean) => {
    if (pending) return;
    setPending(true);
    try {
      await setAgentChatEnabled(next);
      toast.success(
        next
          ? "Agent Chat GUI enabled — Codemux will close. Reopen to apply."
          : "Switched to the classic CLI interface — Codemux will close. Reopen to apply.",
        { duration: 4_000 },
      );
      // Short delay so the toast is visible before the window goes
      // away. Backend has already persisted the flip, so even if the
      // user kills the process before this fires the new state is
      // safe on disk and takes effect on next launch.
      window.setTimeout(() => {
        void invoke<void>("quit_app").catch((err) => {
          console.error("[interface-section] quit_app failed:", err);
          toast.failure("Couldn't close Codemux automatically. Quit and reopen it.", err);
          setPending(false);
        });
      }, 600);
    } catch (err) {
      console.error("[interface-section] toggle failed:", err);
      toast.failure("Couldn't update the interface setting", err);
      setPending(false);
    }
  };

  return (
    <div>
      <SectionHeader
        title="Chat interface"
        description="Choose how Codemux presents agent sessions."
      />

      <div data-settings-row className="space-y-1.5">
        <div className="flex items-center justify-between gap-6">
          <div className="min-w-0 flex-1 space-y-0.5">
            <h3 className="text-body-sm font-medium text-foreground">Agent Chat GUI</h3>
            <p className="max-w-lg text-label leading-relaxed text-pretty text-subtle-foreground">
              The chat-based agent interface with multi-provider model
              selection, MCP server management, and skills sync. On by
              default — turn it off to go back to the classic terminal-first
              (CLI) interface. Your data is preserved either way, and you can
              still launch CLI agents from the GUI — click one in the +
              launcher to open it in a new tab.
            </p>
          </div>
          <Switch
            checked={enabled}
            onCheckedChange={handleToggle}
            disabled={pending}
            aria-label="Toggle Agent Chat GUI"
          />
        </div>

        <button
          type="button"
          onClick={() => setShowDetails((v) => !v)}
          className="flex h-7 items-center gap-1.5 rounded-sm text-label text-muted-foreground transition-colors duration-100 hover:text-foreground"
          aria-expanded={showDetails}
        >
          <ChevronRight
            aria-hidden
            className={cn("size-3 transition-transform duration-150", showDetails && "rotate-90")}
          />
          {showDetails ? "Hide details" : "What's included"}
        </button>

        {showDetails && (
          <ul className="list-disc space-y-1 pl-9 text-label text-muted-foreground marker:text-subtle-foreground">
            <li>
              Chat-based agent interface (Claude, Codex, Cursor, Grok,
              Antigravity, OpenCode)
            </li>
            <li>MCP server runtime and management</li>
            <li>Cross-provider skills system with cross-device sync</li>
            <li>Mode pills (Plan, Debug, Ask) and Shift+Tab cycling</li>
            {/* Brand-free: the same attachment kinds work on every
                hosting product Codemux supports. */}
            <li>File / folder / issue / PR / image attachments</li>
            <li>Multi-provider model picker with favorites</li>
            <li>Permissions UI for tool-call rules</li>
            <li>Home-screen chat landing on empty workspaces</li>
          </ul>
        )}
      </div>
    </div>
  );
}
