import { useState, useEffect, useId, useMemo, useRef, type RefObject } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import {
  ArrowLeft,
  ArrowRight,
  RotateCw,
  Crosshair,
  X,
  Ellipsis,
  ExternalLink,
  Keyboard,
} from "lucide-react";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuRadioGroup,
  DropdownMenuRadioItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { agentBrowserRun, agentBrowserPendingConfirmation, type BrowserPendingConfirmation } from "@/tauri/commands";
import { selectActiveWorkspaceId, useAppStore } from "@/stores/app-store";
import { toast } from "@/lib/toast";
import type { PortInfoSnapshot } from "@/tauri/types";
import {
  BROWSER_VIEWPORT_PRESETS,
  normalizeBrowserUrl,
  runBrowserNav,
  type BrowserNavAction,
  type BrowserViewportPresetId,
} from "./browser-nav";
import { PanelHeader } from "@/components/ui/panel-header";
import { isRemoteClient } from "@/components/remote/is-remote-client";
import { Spinner } from "@/components/ui/spinner";
import { useMobileLayout } from "@/hooks/use-mobile-layout";

type SendPageKey = (key: string, text: string | undefined, keyCode: number) => void;

interface Props {
  browserId: string;
  sessionId?: string;
  currentUrl: string;
  onUrlChange: (url: string) => void;
  onPendingConfirmation?: (sessionId: string, details: BrowserPendingConfirmation) => void;
  /** The stream itself is still coming up — there is no page to act on. */
  loading: boolean;
  inspectorActive: boolean;
  onInspectorToggle: () => void;
  onPageKey?: SendPageKey;
  /** Lets the pane focus the address bar for Ctrl+L. */
  urlInputRef?: RefObject<HTMLInputElement | null>;
  viewportPreset?: BrowserViewportPresetId;
  /** Omitted when the viewer must not resize the shared browser. */
  onViewportPresetChange?: (preset: BrowserViewportPresetId) => void;
}

const NAV_VERB: Record<BrowserNavAction, string> = {
  back: "go back",
  forward: "go forward",
  reload: "reload",
};

const EMPTY_PORTS: PortInfoSnapshot[] = [];

function canOpenExternally(url: string): boolean {
  return /^https?:\/\//i.test(url);
}

export function BrowserToolbar({
  browserId,
  sessionId,
  currentUrl,
  onUrlChange,
  onPendingConfirmation,
  loading,
  inspectorActive,
  onInspectorToggle,
  onPageKey,
  urlInputRef,
  viewportPreset = "fit",
  onViewportPresetChange,
}: Props) {
  const mobile = useMobileLayout();
  const cmdId = sessionId ?? browserId;
  const localAddressRef = useRef<HTMLInputElement>(null);
  const addressRef = urlInputRef ?? localAddressRef;
  const [urlInput, setUrlInput] = useState(currentUrl);
  const [navigating, setNavigating] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // Bumped by each new navigation so a stale `open` that resolves late
  // cannot clear a newer spinner or overwrite the URL.
  const navTokenRef = useRef(0);
  // The navigation Stop was pressed on. Agent-browser may run commands
  // one at a time, so `window.stop()` can land after `open` finished: the
  // page still arrives then, and the address has to follow it.
  const stoppedTokenRef = useRef(-1);
  const errorId = useId();
  const portsListId = useId();

  const activeWorkspaceId = useAppStore(selectActiveWorkspaceId);
  const detectedPorts = useAppStore((s) => s.appState?.detected_ports ?? EMPTY_PORTS);
  const portSuggestions = useMemo(() => {
    const ports = new Set<number>();
    for (const p of detectedPorts) {
      if (p.workspace_id && p.workspace_id === activeWorkspaceId) ports.add(p.port);
    }
    return [...ports].sort((a, b) => a - b).map((port) => `http://localhost:${port}`);
  }, [detectedPorts, activeWorkspaceId]);

  // Sync URL bar when currentUrl prop changes (e.g., agent navigation).
  useEffect(() => {
    if (mobile && addressRef.current === document.activeElement) return;
    setUrlInput(currentUrl);
  }, [addressRef, currentUrl, mobile]);

  const navigate = async (raw: string) => {
    if (!raw.trim()) return;
    const normalized = normalizeBrowserUrl(raw);
    const token = ++navTokenRef.current;
    setError(null);
    setNavigating(true);
    try {
      await agentBrowserRun(cmdId, "open", { url: normalized });
      if (token !== navTokenRef.current) return;
      if (!isRemoteClient()) {
        const pending = await agentBrowserPendingConfirmation(cmdId);
        if (token !== navTokenRef.current) return;
        if (pending) {
          onPendingConfirmation?.(cmdId, pending);
          return;
        }
      }
      onUrlChange(normalized);
      setUrlInput(normalized);
    } catch (err) {
      // An abort after Stop is what the user asked for, not a failure.
      if (token !== navTokenRef.current || token === stoppedTokenRef.current) return;
      setError(`Couldn't open ${normalized}: ${String(err)}`);
    } finally {
      if (token === navTokenRef.current) setNavigating(false);
    }
  };

  const stop = () => {
    stoppedTokenRef.current = navTokenRef.current;
    setNavigating(false);
    agentBrowserRun(cmdId, "eval", { script: "window.stop()" }).catch(() => {});
  };

  const runNav = (action: BrowserNavAction) => {
    setError(null);
    runBrowserNav(cmdId, action)
      .then(async () => {
        if (isRemoteClient()) return;
        const pending = await agentBrowserPendingConfirmation(cmdId);
        if (pending) onPendingConfirmation?.(cmdId, pending);
      })
      .catch((err) => setError(`Couldn't ${NAV_VERB[action]}: ${String(err)}`));
  };

  const openInSystemBrowser = () => {
    openUrl(currentUrl).catch((err) => {
      toast.error("Couldn't open the page", { description: String(err) });
    });
  };

  // A remote viewer's system browser runs on another machine, where a
  // localhost URL points somewhere else entirely.
  const canOpenInSystemBrowser = !isRemoteClient();
  const showOverflow = mobile || canOpenInSystemBrowser || !!onViewportPresetChange;

  const handleKeyDown = (e: React.KeyboardEvent<HTMLInputElement>) => {
    if (e.key === "Enter" && !e.nativeEvent.isComposing) {
      e.preventDefault();
      if (mobile && urlInput.trim()) e.currentTarget.blur();
      navigate(urlInput);
    }
  };

  return (
    <>
      <PanelHeader data-browser-toolbar className="gap-0.5 px-2.5">
        <Button
          variant="ghost"
          size="icon-xs"
          aria-label="Back"
          title="Back (Alt+Left)"
          onClick={() => runNav("back")}
        >
          <ArrowLeft className="size-3.5" />
        </Button>
        {!mobile && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Forward"
            title="Forward (Alt+Right)"
            onClick={() => runNav("forward")}
          >
            <ArrowRight className="size-3.5" />
          </Button>
        )}
        {navigating ? (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Stop"
            title="Stop loading"
            onClick={stop}
          >
            <X className="size-3.5" />
          </Button>
        ) : !mobile && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label={loading ? "Connecting" : "Refresh"}
            title={loading ? "Connecting to the browser" : "Refresh (Ctrl+R)"}
            disabled={loading}
            onClick={() => runNav("reload")}
          >
            {loading ? (
              <Spinner className="size-3.5" />
            ) : (
              <RotateCw className="size-3.5" />
            )}
          </Button>
        )}
        {!mobile && (
          <Button
            variant="ghost"
            size="icon-xs"
            aria-label="Element Inspector"
            title="Element Inspector (Ctrl+Shift+I)"
            className={inspectorActive ? "bg-sel text-foreground" : ""}
            onClick={onInspectorToggle}
          >
            <Crosshair className="size-3.5" />
          </Button>
        )}
        <Input
          ref={addressRef}
          inputMode="url"
          enterKeyHint="go"
          autoCapitalize="none"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          value={urlInput}
          onChange={(e) => {
            setUrlInput(e.target.value);
            if (error) setError(null);
          }}
          onKeyDown={handleKeyDown}
          onFocus={(e) => e.target.select()}
          placeholder="Search or enter address"
          aria-label="Address"
          aria-invalid={error ? true : undefined}
          aria-describedby={error ? errorId : undefined}
          list={portSuggestions.length > 0 ? portsListId : undefined}
          className="mx-1 h-7 flex-1 font-mono text-label aria-invalid:ring-1 [&::-webkit-calendar-picker-indicator]:hidden"
        />
        {mobile && (
          <button
            type="button" data-address-cancel
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => {
              setUrlInput(currentUrl);
              setError(null);
              addressRef.current?.blur();
            }}
          >
            Cancel
          </button>
        )}
        {portSuggestions.length > 0 && (
          <datalist id={portsListId}>
            {portSuggestions.map((url) => (
              <option key={url} value={url} />
            ))}
          </datalist>
        )}
        {mobile && onPageKey && <PageKeyboard onPageKey={onPageKey} />}
        {showOverflow && (
          <DropdownMenu>
            <DropdownMenuTrigger asChild>
              <Button variant="ghost" size="icon-xs" aria-label="More browser actions"
                className={mobile && inspectorActive ? "bg-sel text-foreground" : ""}>
                <Ellipsis className="size-3.5" />
              </Button>
            </DropdownMenuTrigger>
            <DropdownMenuContent align="end" className="w-56">
              {mobile && (
                <>
                  <DropdownMenuItem onSelect={() => runNav("forward")}>
                    <ArrowRight /> Forward
                  </DropdownMenuItem>
                  <DropdownMenuItem disabled={loading || navigating} onSelect={() => runNav("reload")}>
                    <RotateCw /> Refresh
                  </DropdownMenuItem>
                  <DropdownMenuItem onSelect={onInspectorToggle}>
                    <Crosshair /> {inspectorActive ? "Stop inspecting" : "Inspect element"}
                  </DropdownMenuItem>
                </>
              )}
              {canOpenInSystemBrowser && (
                <DropdownMenuItem
                  disabled={!canOpenExternally(currentUrl)}
                  onSelect={openInSystemBrowser}
                >
                  <ExternalLink className="size-3.5" />
                  Open in system browser
                </DropdownMenuItem>
              )}
              {onViewportPresetChange && (
                <>
                  {canOpenInSystemBrowser && <DropdownMenuSeparator />}
                  <DropdownMenuLabel>Viewport</DropdownMenuLabel>
                  <DropdownMenuRadioGroup
                    value={viewportPreset}
                    onValueChange={(value) => {
                      const preset = BROWSER_VIEWPORT_PRESETS.find((p) => p.id === value);
                      if (preset) onViewportPresetChange(preset.id);
                    }}
                  >
                    {BROWSER_VIEWPORT_PRESETS.map((preset) => (
                      <DropdownMenuRadioItem key={preset.id} value={preset.id}>
                        <span className="flex-1">{preset.label}</span>
                        {preset.size && (
                          <span className="text-label tabular-nums text-muted-foreground">
                            {preset.size.width}×{preset.size.height}
                          </span>
                        )}
                      </DropdownMenuRadioItem>
                    ))}
                  </DropdownMenuRadioGroup>
                </>
              )}
            </DropdownMenuContent>
          </DropdownMenu>
        )}
      </PanelHeader>
      {error && (
        <p
          id={errorId}
          role="alert"
          title={error}
          className="shrink-0 truncate px-3.5 pb-1.5 text-label text-bad"
        >
          {error}
        </p>
      )}
    </>
  );
}

// A canvas cannot summon a software keyboard. Keep an empty native field
// focused during typing and forward only committed text (including IME).
// The invisible character lets Android signal Backspace via an input event
// even on keyboards that report every key as "Unidentified".
const START = "\u200b";
const PAGE_KEYS = new Map([
  ["Backspace", 8], ["Enter", 13], ["Delete", 46],
  ["ArrowLeft", 37], ["ArrowUp", 38], ["ArrowRight", 39], ["ArrowDown", 40],
]);

function PageKeyboard({ onPageKey }: { onPageKey: SendPageKey }) {
  const field = useRef<HTMLInputElement>(null);
  const [active, setActive] = useState(false);
  const reset = (input: HTMLInputElement) => {
    input.value = START;
    input.setSelectionRange(1, 1);
  };
  const commit = (input: HTMLInputElement) => {
    if (input.value === "") onPageKey("Backspace", undefined, 8);
    const text = input.value.startsWith(START) ? input.value.slice(1) : input.value;
    if (text) onPageKey(text.length === 1 ? text : "Unidentified", text, 0);
    reset(input);
  };
  return (
    <div data-browser-keyboard>
      <span>Typing on page</span>
      <Button
        variant="ghost" size="icon-xs" aria-label={active ? "Hide browser keyboard" : "Type on browser page"}
        onPointerDown={(event) => event.preventDefault()}
        onClick={() => {
          if (field.current === document.activeElement) field.current?.blur();
          else field.current?.focus({ preventScroll: true });
        }}
      >
        <Keyboard />
        <span>Done</span>
      </Button>
      <input
        ref={field}
        aria-label="Browser page keyboard"
        defaultValue={START}
        tabIndex={-1}
        autoComplete="off"
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        onFocus={(event) => { setActive(true); reset(event.currentTarget); }}
        onBlur={(event) => { setActive(false); reset(event.currentTarget); }}
        onInput={(event) => {
          if (!(event.nativeEvent as InputEvent).isComposing) commit(event.currentTarget);
        }}
        onCompositionEnd={(event) => commit(event.currentTarget)}
        onKeyDown={(event) => {
          if (event.nativeEvent.isComposing) return;
          const code = PAGE_KEYS.get(event.key);
          if (code) {
            event.preventDefault();
            onPageKey(event.key, undefined, code);
          }
        }}
      />
    </div>
  );
}
