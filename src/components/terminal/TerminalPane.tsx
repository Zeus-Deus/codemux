import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { useEffect, useState, useRef, useCallback, useMemo, memo } from "react";
import { Terminal } from "@xterm/xterm";
import { FitAddon } from "@xterm/addon-fit";
import { SerializeAddon } from "@xterm/addon-serialize";
import { WebglAddon } from "@xterm/addon-webgl";
import { Unicode11Addon } from "@xterm/addon-unicode11";
import { SearchAddon } from "@xterm/addon-search";
import { Copy, Keyboard, Monitor, RotateCcw, Smartphone } from "lucide-react";
import { Button } from "@/components/ui/button";
import { useConfirm } from "@/components/ui/confirm-dialog";
import { StatusSymbol } from "@/components/ui/status-indicator";
import { shouldLoadWebglAddon } from "./webgl-renderer-probe";
import { isAppShortcut } from "@/lib/app-shortcuts";
import { matchesKeyCombo } from "@/lib/keybind-utils";
import {
  KITTY_FUNCTIONAL_KEYS,
  BACKSPACE_CODEPOINT,
  csiUModifier,
  csiUSequence,
  scanKittySequences,
  applyKittyStack,
  kittyFlags,
} from "@/lib/kitty-keyboard";
import { resolveKeybinds } from "@/hooks/use-resolved-keybinds";
import {
  endSubMeasure,
  markPaneReady,
  startSubMeasure,
} from "@/lib/perf/interaction-trace";
import { useSyncedSettingsStore } from "@/stores/synced-settings-store";
import {
  getTerminalCursorStyle,
  selectLegacyTerminalFontFamily,
  useSettingsStore,
} from "@/stores/settings-store";
import { resolveTerminalFontFamily, resolveTypographySettings } from "@/lib/typography";
import { applyTerminalTypography } from "@/lib/terminal-typography";
import {
  resizePty,
  detachPtyOutput,
  attachPtyOutput,
  pausePtyOutput,
  resumePtyOutput,
  getTerminalStatus,
  clearAgentStatus,
  getTerminalScrollback,
  cacheTerminalScrollback,
  uncacheTerminalScrollback,
  restartTerminalSession,
  closePane,
  createBrowserPane,
  fileExists,
  Channel,
  type ScrollbackPayload,
} from "@/tauri/commands";
import { openExternalUrl } from "@/lib/open-url";
import { openRightPanelDoc } from "@/lib/open-right-panel-doc";
import { toast } from "@/lib/toast";
import { copyToClipboard, COPY_FAILED_MESSAGE } from "@/lib/clipboard";
import {
  findTerminalLinks,
  hyperlinkDestination,
  hyperlinkTitle,
  isLoopbackUrl,
  rangeForMatch,
  readLogicalLine,
  resolveTerminalPath,
  terminalHyperlinkTarget,
  type TerminalLinkMatch,
} from "./terminal-links";
import { describeTerminalStatus, reconcileMountedStatus } from "./terminal-status-view";
import { TerminalFindBar } from "./TerminalFindBar";
import { writePtyInput } from "./pty-input";
import { registerTerminalForSerialize } from "@/hooks/use-scrollback-serializer";
import { createWritePump } from "./terminal-write-pump";
import { createIdleScrollbackSerializer } from "./scrollback-idle-serializer";
import { parkTeardown, flushTeardown } from "./deferred-teardown";
import { useAppStore, getSessionWorkspaceId } from "@/stores/app-store";
import { releaseRemoteChannel } from "@/remote/channel";
import { remoteViewHost } from "@/remote/client-view";
import { useRemoteReconnectEpoch } from "@/remote/remote-connection-store";
import {
  useTerminalCwdStore,
  parseOsc7,
} from "@/stores/terminal-cwd-store";
import { onTerminalStatus } from "@/tauri/events";
import { useSyntaxThemeColors } from "@/hooks/use-theme-colors";
import { themeColorsToXtermTheme } from "@/lib/xterm-theme";
import { useTauriEvent } from "@/hooks/use-tauri-event";
import type { TerminalStatusPayload } from "@/tauri/types";

const MOBILE_KEYS = [
  ["Esc", "\x1b"], ["Tab", "\t"], ["Ctrl C", "\x03"],
  ["↑", "\x1b[A"], ["↓", "\x1b[B"], ["←", "\x1b[D"], ["→", "\x1b[C"],
] as const;

interface Props {
  sessionId: string;
  paneId?: string;
  focused: boolean;
  visible: boolean;
  title: string;
}

// How long the status overlay takes to fade out once the session is alive
// (state → ready, or first output on a migrating pane). Must match the
// `transition: opacity` duration on `.terminal-overlay` in globals.css so the
// element is only removed from layout (display:none) after the fade completes.
const OVERLAY_FADE_MS = 150;

const LINK_HINT = "Ctrl+click to open";

const pendingRestarts = new Map<string, Promise<boolean | null>>();

const EXIT_CHIP_CLASS = "status-meta text-label font-mono";
const EXIT_CHIP_TONE = {
  success: "text-ok",
  danger: "text-bad",
} as const;

function isOpenGesture(event: MouseEvent): boolean {
  return event.ctrlKey || event.metaKey;
}

function extractBytes(payload: unknown): Uint8Array | null {
  if (payload instanceof Uint8Array) return payload;
  if (payload instanceof ArrayBuffer) return new Uint8Array(payload);
  if (Array.isArray(payload)) return new Uint8Array(payload as number[]);
  if (typeof payload === "string") return new TextEncoder().encode(payload);
  return null;
}

/** True while the terminal is showing the alternate screen (vim, htop,
 *  Claude Code, …). Alt-screen content serializes to garbage and is never
 *  cached or restored. */
function isAltScreen(t: Terminal): boolean {
  return t.buffer.active.type === "alternate";
}

export const TerminalPane = memo(function TerminalPane({ sessionId, paneId, focused, visible }: Props) {
  const mobile = useMobileLayout();
  const mobileRef = useRef(mobile);
  const reconnectEpoch = useRemoteReconnectEpoch();
  mobileRef.current = mobile;
  const [phoneControl, setPhoneControl] = useState(false);
  const phoneControlRef = useRef(phoneControl);
  phoneControlRef.current = phoneControl;
  const mirrorSize = useAppStore(s => s.appState?.terminal_sessions.find(t => t.session_id === sessionId));
  const syntaxTheme = useSyntaxThemeColors();
  const typographyAppearance = useSyncedSettingsStore((s) => s.settings.appearance);
  const legacyTerminalFamily = useSettingsStore(selectLegacyTerminalFontFamily);
  const typography = useMemo(
    () => resolveTypographySettings(typographyAppearance),
    [typographyAppearance],
  );
  const terminalFamily = resolveTerminalFontFamily(typography, legacyTerminalFamily);

  const shellRef = useRef<HTMLDivElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);
  const termRef = useRef<Terminal | null>(null);
  const fitAddonRef = useRef<FitAddon | null>(null);
  const replayReadyRef = useRef(false);
  const pendingSizeSyncRef = useRef(false);
  const serializeAddonRef = useRef<SerializeAddon | null>(null);
  const webglAddonRef = useRef<WebglAddon | null>(null);
  const attachedSessionRef = useRef<string | null>(null);
  const attachedGenerationRef = useRef<number | null>(null);
  const restoredCapturesRef = useRef<Record<string, string>>({});
  const kittyStackRef = useRef<number[]>([]);
  const kittyLevelRef = useRef(0);
  const statusRef = useRef<TerminalStatusPayload>({
    session_id: sessionId,
    state: "starting",
    message: "Starting shell…",
    exit_code: null,
  });
  const statusOverlayRef = useRef<HTMLDivElement>(null);
  const restartRef = useRef<(() => Promise<void>) | null>(null);
  const [search, setSearch] = useState<SearchAddon | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [findToken, setFindToken] = useState(0);
  const { confirm, dialog: linkConfirmDialog } = useConfirm();
  const overlayHideTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const ptyDecoderRef = useRef(new TextDecoder("utf-8", { fatal: false }));
  const blockNewlineRef = useRef<((e: Event) => void) | null>(null);
  const dataDisposableRef = useRef<{ dispose: () => void } | null>(null);
  const resizeObserverRef = useRef<ResizeObserver | null>(null);
  const resizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const windowResizeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const sessionIdRef = useRef(sessionId);
  sessionIdRef.current = sessionId;
  const visibleRef = useRef(visible);
  visibleRef.current = visible;
  const previousVisibilityRef = useRef(visible);

  const scanKittyProtocol = useCallback((data: Uint8Array | string) => {
    const str =
      typeof data === "string"
        ? data
        : ptyDecoderRef.current.decode(data);

    const scan = scanKittySequences(str);

    // Respond to Kitty keyboard protocol query (\x1b[?u) with current flags.
    // Apps (Claude Code, nvim, etc.) send this to check if the terminal
    // supports enhanced key reporting before pushing Kitty mode.
    if (scan.hasQuery) {
      writePtyInput(
        sessionIdRef.current,
        `\x1b[?${kittyFlags(kittyStackRef.current)}u`,
      );
    }

    kittyStackRef.current = applyKittyStack(
      kittyStackRef.current,
      scan.pushValues,
      scan.popCount,
      scan.hasDAQuery,
    );
    kittyLevelRef.current = kittyFlags(kittyStackRef.current);
  }, []);

  const syncTerminalSize = useCallback(async () => {
    const term = termRef.current;
    const fitAddon = fitAddonRef.current;
    if (!term || !fitAddon || !visibleRef.current) return;
    if (!replayReadyRef.current) {
      pendingSizeSyncRef.current = true;
      return;
    }

    if (mobileRef.current && !phoneControlRef.current) {
      const session = useAppStore.getState().appState?.terminal_sessions.find(s => s.session_id === sessionIdRef.current);
      if (session) term.resize(Math.max(2, session.cols), Math.max(1, session.rows));
      return;
    }
    fitAddon.fit();
    if (term.cols === 0 || term.rows === 0) return;

    try {
      await resizePty(sessionIdRef.current, term.cols, term.rows);
    } catch (err) {
      console.error("Failed to resize PTY:", err);
    }
  }, []);

  const updateStatusOverlay = useCallback((status: TerminalStatusPayload) => {
    const previous = statusRef.current;
    statusRef.current = status.restart_token === undefined && previous.session_id === status.session_id
      ? { ...status, restart_token: previous.restart_token }
      : status;
    if (status.state === "ready") {
      const target = getSessionWorkspaceId(status.session_id) ?? undefined;
      markPaneReady("terminal", { target });
    }
    const el = statusOverlayRef.current;
    if (!el) return;
    if (status.state === "ready") {
      if (overlayHideTimerRef.current === null && el.style.display !== "none") {
        el.style.opacity = "0";
        overlayHideTimerRef.current = setTimeout(() => {
          overlayHideTimerRef.current = null;
          if (statusRef.current.state === "ready") el.style.display = "none";
        }, OVERLAY_FADE_MS);
      }
      return;
    }
    if (overlayHideTimerRef.current !== null) {
      clearTimeout(overlayHideTimerRef.current);
      overlayHideTimerRef.current = null;
    }
    el.style.display = "flex";
    el.style.opacity = "1";
    el.className = `terminal-overlay ${status.state} absolute inset-0 z-0 flex items-center justify-center p-6 bg-background`;
    const view = describeTerminalStatus(status);
    const show = (selector: string, shown: boolean, display = "block") => {
      const node = el.querySelector<HTMLElement>(selector);
      if (node) node.style.display = shown ? display : "none";
    };
    show(".status-indicator .spinner", view.indicator === "spinner");
    const failedExit = view.indicator === "exited" && view.exitCode?.tone === "danger";
    show(".status-indicator .warning", view.indicator === "warning" || failedExit, "flex");
    show(".status-indicator .exited", view.indicator === "exited" && !failedExit);
    const h2 = el.querySelector("h2");
    const p = el.querySelector("p");
    const code = el.querySelector<HTMLElement>(".status-meta");
    if (h2) h2.textContent = view.heading;
    if (p) p.textContent = status.message ?? "Waiting for shell status…";
    if (code) {
      code.textContent = view.exitCode?.label ?? "";
      code.className = view.exitCode
        ? `${EXIT_CHIP_CLASS} ${EXIT_CHIP_TONE[view.exitCode.tone]}`
        : EXIT_CHIP_CLASS;
      code.style.display = view.exitCode ? "" : "none";
    }
    show(".status-actions", view.actions !== "none", "flex");
    show(".status-actions .status-copy", view.actions === "retry", "");
    const restart = el.querySelector<HTMLButtonElement>(".status-actions .status-restart");
    const restartLabel = restart?.querySelector(".status-restart-label");
    if (restartLabel) {
      restartLabel.textContent = view.actions === "retry" ? "Retry" : "Restart shell";
    }
    const active = document.activeElement;
    if (
      view.actions !== "none" &&
      restart &&
      (containerRef.current?.contains(active) || el.contains(active))
    ) {
      restart.focus();
    }
  }, []);

  useTauriEvent(
    onTerminalStatus,
    useCallback(
      (payload: TerminalStatusPayload) => {
        if (payload.session_id !== sessionIdRef.current) return;
        updateStatusOverlay(payload);
      },
      [updateStatusOverlay],
    ),
    [],
  );

  useEffect(() => {
    const sid = sessionId;
    const host = remoteViewHost();
    const restartKey = JSON.stringify([host, sid]);

    // Switching back to a session whose teardown is still parked (A → B → A):
    // finish it NOW, before this mount builds a second Terminal for the same
    // session. Two invariants depend on it — the parked job's serialize +
    // `cacheTerminalScrollback` must land before the read below, and its WebGL
    // context must be released before we allocate the replacement (see the
    // context-cap note in `deferred-teardown.ts`).
    flushTeardown(sid);

    const containerEl = containerRef.current;
    if (!containerEl) return;

    replayReadyRef.current = false;
    pendingSizeSyncRef.current = false;
    const savedSession = useAppStore.getState().appState?.terminal_sessions.find(
      (session) => session.session_id === sid,
    );
    const term = new Terminal({
      cols: Math.max(2, savedSession?.cols || 80),
      rows: Math.max(1, savedSession?.rows || 24),
      fontFamily: terminalFamily,
      theme: themeColorsToXtermTheme(syntaxTheme),
      convertEol: false,
      cursorBlink: true,
      cursorWidth: 2,
      lineHeight: 1.15,
      letterSpacing: 0,
      fontSize: typography.terminalSize,
      cursorStyle: getTerminalCursorStyle() as "bar" | "block" | "underline",
      altClickMovesCursor: true,
      allowProposedApi: true,
      // OSC 8 hyperlinks: same gesture and routing as detected links. Their
      // label is arbitrary program output that can hide, wrap or restyle the
      // text the user sees, so every one is confirmed, showing the real
      // address, before it opens. Detected links show their own address and
      // keep opening directly.
      linkHandler: {
        allowNonHttpProtocols: true,
        activate: (event, uri) => {
          if (!isOpenGesture(event)) return;
          const target = terminalHyperlinkTarget(uri);
          if (!target) return;
          const host = hyperlinkDestination(target);
          void confirm({
            title: "Open terminal link?",
            description: (
              <>
                Terminal link text can differ from where it goes. Check the address before opening it.
                <span
                  tabIndex={host ? 0 : undefined}
                  className="mt-3 block max-h-16 overflow-y-auto break-all text-left text-foreground"
                >
                  {host ? (
                    <>
                      Opens <span className="font-mono font-medium">{host}</span>
                    </>
                  ) : (
                    "Opens your mail app with the address below"
                  )}
                </span>
                <span
                  tabIndex={0}
                  className="mt-2 block max-h-32 select-text overflow-y-auto break-all rounded-lg bg-muted px-3 py-2 text-left font-mono text-label text-muted-foreground"
                >
                  {target}
                </span>
              </>
            ),
            confirmLabel: "Open link",
            returnFocus: () => {
              if (containerEl.isConnected && termRef.current === term && visibleRef.current) {
                term.focus();
              }
            },
          }).then((confirmed) => {
            if (confirmed) openUrl(target);
          });
        },
        hover: (_event, uri) => {
          containerEl.title = hyperlinkTitle(uri, LINK_HINT);
        },
        leave: () => {
          containerEl.removeAttribute("title");
        },
      },
    });

    const fitAddon = new FitAddon();
    const serializeAddon = new SerializeAddon();
    const searchAddon = new SearchAddon();
    term.loadAddon(fitAddon);
    term.loadAddon(serializeAddon);
    term.loadAddon(searchAddon);
    term.open(containerEl);

    term.loadAddon(new Unicode11Addon());
    term.unicode.activeVersion = "11";

    function openUrl(url: string) {
      if (paneId && isLoopbackUrl(url)) {
        createBrowserPane(paneId, url).catch(() => void openExternalUrl(url));
        return;
      }
      void openExternalUrl(url);
    }

    function openFile(link: Extract<TerminalLinkMatch, { kind: "file" }>) {
      const cwd =
        useTerminalCwdStore.getState().cwds[sid]?.cwd ??
        useAppStore.getState().appState?.terminal_sessions.find((s) => s.session_id === sid)?.cwd;
      const target = resolveTerminalPath(link.path, cwd);
      const workspaceId = getSessionWorkspaceId(sid);
      if (!target || !workspaceId) {
        toast.error(`Can't open ${link.path}`, {
          description: "This terminal's working directory is unknown.",
        });
        return;
      }
      fileExists(target)
        .catch(() => true)
        .then((exists) => {
          if (exists) openRightPanelDoc(workspaceId, target, link.line, link.column);
          else toast.error(`File not found: ${target}`);
        });
    }

    const linkProviderDisposable = term.registerLinkProvider({
      provideLinks: (bufferLine, callback) => {
        const { text, cells } = readLogicalLine(term, bufferLine - 1);
        const links = findTerminalLinks(text).flatMap((match) => {
          const range = rangeForMatch(cells, match.start, match.end);
          // A wrapped link is reported for each of its rows; keep only the
          // ones that cross the row xterm asked about.
          if (!range || range.start.y > bufferLine || range.end.y < bufferLine) return [];
          return [
            {
              range,
              text: text.slice(match.start, match.end),
              decorations: { pointerCursor: true, underline: true },
              activate: (event: MouseEvent) => {
                if (!isOpenGesture(event)) return;
                if (match.kind === "url") openUrl(match.url);
                else openFile(match);
              },
              hover: () => {
                containerEl.title = LINK_HINT;
              },
              leave: () => {
                containerEl.removeAttribute("title");
              },
            },
          ];
        });
        callback(links.length > 0 ? links : undefined);
      },
    });

    // ── WebGL renderer (hardware GL only) ──
    // Offload glyph rendering to the GPU — substantially faster and smoother
    // for the long-running, high-output agent sessions Codemux runs. Must load
    // AFTER term.open() because the addon needs the opened terminal's DOM
    // element. Gated on a one-time probe (`webgl-renderer-probe.ts`): when the
    // WebView's WebGL2 is backed by a software rasterizer (SwiftShader,
    // llvmpipe, …) the addon *constructs fine* but rasterizes every frame on
    // the CPU, which adds per-keystroke input latency vs the DOM renderer —
    // the v0.9.0 typing-lag regression. Linux WebKitGTK is declined outright
    // (masked renderer strings + documented input-lag history; see the probe
    // module for the full policy and the localStorage escape hatch). Also
    // wrapped in try/catch so an environment without WebGL2 support falls
    // back to the default DOM renderer instead of throwing and breaking the
    // whole pane.
    let webglAddon: WebglAddon | null = null;
    if (shouldLoadWebglAddon().use) {
      try {
        const addon = new WebglAddon();
        // Required: when the GPU drops the canvas context, dispose the addon so
        // xterm falls back to the DOM renderer rather than rendering a blank pane.
        addon.onContextLoss(() => {
          addon.dispose();
          webglAddon = null;
          webglAddonRef.current = null;
        });
        term.loadAddon(addon);
        webglAddon = addon;
      } catch (err) {
        console.warn(
          "[codemux::terminal] WebGL renderer unavailable, using DOM renderer:",
          err,
        );
        webglAddon = null;
      }
    }

    termRef.current = term;
    fitAddonRef.current = fitAddon;
    serializeAddonRef.current = serializeAddon;
    webglAddonRef.current = webglAddon;
    kittyStackRef.current = [];
    kittyLevelRef.current = 0;
    setSearch(searchAddon);

    term.attachCustomKeyEventHandler((ev) => {
      // Escape / Ctrl+C — clear this pane's Working/Permission status.
      // Claude Code's Stop hook does NOT fire on user interrupts (Ctrl+C, Escape).
      // Check this specific pane's status to avoid false positives (e.g. vim).
      if (ev.type === "keydown" && paneId) {
        const isInterrupt =
          ev.key === "Escape" ||
          (ev.key === "c" && ev.ctrlKey && !ev.shiftKey && !ev.altKey);
        if (isInterrupt) {
          const status =
            useAppStore.getState().appState?.pane_statuses[paneId];
          if (status === "working" || status === "permission") {
            clearAgentStatus(sid).catch(console.error);
          }
          return true;
        }
      }
      if (isAppShortcut(ev)) return false;
      // Modern terminals unconditionally send CSI u for modified
      // functional keys (Enter, Tab, Space). This lets CLI apps like
      // Claude Code distinguish Shift+Enter from Enter without
      // requiring Kitty protocol negotiation.
      // Backspace is only CSI-u-encoded when Kitty mode is active so
      // that backward-kill-word (Ctrl+Backspace → \x17) still works
      // in plain shells.
      {
        const codepoint = KITTY_FUNCTIONAL_KEYS.get(ev.key);
        const mod = csiUModifier(ev);
        if (codepoint !== undefined && mod > 1) {
          const isBackspace = codepoint === BACKSPACE_CODEPOINT;
          if (!isBackspace || kittyLevelRef.current > 0) {
            if (ev.type === "keydown") {
              writePtyInput(sid, csiUSequence(codepoint, mod));
            }
            ev.preventDefault?.();
            return false;
          }
        }
      }
      const overrides = useSyncedSettingsStore.getState().settings.keyboard.shortcuts;
      const resolved = resolveKeybinds(overrides);
      const killCombo = resolved.getKeysForAction("backwardKillWord");
      const copyCombo = resolved.getKeysForAction("copySelection");
      const pasteCombo = resolved.getKeysForAction("pasteTerminal");
      const findCombo = resolved.getKeysForAction("terminalFind");

      if (findCombo && !isAltScreen(term) && matchesKeyCombo(ev, findCombo)) {
        if (ev.type === "keydown") {
          setFindOpen(true);
          setFindToken((token) => token + 1);
        }
        ev.preventDefault?.();
        return false;
      }
      if (killCombo && matchesKeyCombo(ev, killCombo)) {
        if (ev.type === "keydown") {
          writePtyInput(sid, "\x17");
        }
        ev.preventDefault?.();
        return false;
      }
      if (copyCombo && matchesKeyCombo(ev, copyCombo)) {
        if (ev.type === "keydown") {
          const selection = term.getSelection();
          if (selection) void copyToClipboard(selection).then((ok) => {
            if (!ok) toast.error(COPY_FAILED_MESSAGE);
          });
        }
        ev.preventDefault?.();
        return false;
      }
      if (pasteCombo && matchesKeyCombo(ev, pasteCombo) && navigator.clipboard?.readText) {
        if (ev.type === "keydown") {
          navigator.clipboard
            .readText()
            .then((text) => { if (text) term.paste(text); })
            .catch(console.error);
        }
        ev.preventDefault?.();
        return false;
      }
      return true;
    });

    const blockNewline = (e: Event) => {
      if (kittyLevelRef.current <= 0) return;
      const ie = e as InputEvent;
      if (
        ie.inputType === "insertLineBreak" ||
        ie.inputType === "insertParagraph" ||
        (ie.inputType === "insertText" && ie.data === "\n")
      ) {
        e.stopPropagation();
        e.preventDefault();
      }
    };
    containerEl.addEventListener("input", blockNewline, true);
    blockNewlineRef.current = blockNewline;

    // ── OSC 7: shell-reported working directory ──
    // Shells with integration (fish, vte-patched bash, kitty/zsh setups)
    // emit `ESC ] 7 ; file://host/path ST` on every prompt. Tapping it here
    // is free — the sequence already arrives on the wire and xterm silently
    // drops it today — and it's the only cwd source that works for
    // remote/SSH panes, where the shell's pid lives on another machine.
    // Sessions whose shell stays quiet are covered by the `/proc` poller
    // instead (see `use-terminal-cwd-poll.ts`).
    //
    // Returning false lets xterm continue its default handling of the
    // sequence rather than swallowing it, keeping us a passive observer.
    const osc7Disposable = term.parser.registerOscHandler(7, (payload) => {
      const cwd = parseOsc7(payload);
      // `getState()` rather than a subscribed selector: this pane must not
      // re-render when its own cwd changes — only the header in `PaneNode`
      // subscribes, and a `cd` shouldn't churn the xterm instance.
      if (cwd) useTerminalCwdStore.getState().setCwd(sid, cwd, "osc7");
      return false;
    });

    const dataDisposable = term.onData((data) => writePtyInput(sid, data));
    dataDisposableRef.current = dataDisposable;

    const timedSerialize = (
      sa: SerializeAddon,
    ): { data: string; ms: number; lines: number } => {
      const lines =
        useSyncedSettingsStore.getState().settings.session_restore
          .scrollback_lines;
      const start = performance.now();
      const data = sa.serialize({ scrollback: lines });
      return { data, ms: performance.now() - start, lines };
    };

    const buildScrollbackPayload = (
      opts: { precomputedData?: string; trigger: "unmount" | "close" },
    ): ScrollbackPayload | null => {
      const t = term;
      const sa = serializeAddon;

      const appState = useAppStore.getState().appState;
      if (!appState) return null;

      const session = appState.terminal_sessions.find(
        (s) => s.session_id === sid,
      );
      if (!session) return null;

      const workspaceId = getSessionWorkspaceId(sid);

      const pre = opts.precomputedData;

      const isAlternateBuffer = pre !== undefined ? false : isAltScreen(t);

      // Alt-screen content is garbled when serialized and is therefore NEVER
      // restored (the mount path guards on `!meta.alternate_buffer`). Running
      // serializeAddon.serialize on it anyway is pure wasted main-thread work
      // that blocks the workspace switch — and the dominant case here is
      // exactly the long-running TUI agents (Claude Code, lazygit, vim, btop)
      // the user switches between. Skip the serialize for alt-screen panes and
      // persist an empty buffer with the flag set; the live PTY reattach
      // replay reconstructs the screen on return regardless.
      let data: string;
      if (pre !== undefined) {
        data = pre;
      } else if (isAlternateBuffer) {
        data = "";
      } else {
        const { data: freshData, ms } = timedSerialize(sa);
        data = freshData;
        if (ms > 30) {
          // eslint-disable-next-line no-console
          console.info(
            `[codemux::terminal-serialize] sid=${sid.slice(0, 8)} ` +
              `trigger=${opts.trigger} serialize=${ms.toFixed(0)}ms ` +
              `bytes=${data.length} alt=${isAlternateBuffer}`,
          );
        }
      }

      return {
        pane_id: paneId ?? sid,
        session_id: sid,
        workspace_id: workspaceId ?? "",
        working_directory: session.cwd,
        original_command: session.original_command,
        cols: session.cols,
        rows: session.rows,
        data,
        adapter_captures: {
          ...restoredCapturesRef.current,
          ...(session.adapter_captures ?? {}),
        },
        adapter_id: null,
        alternate_buffer: isAlternateBuffer,
      };
    };

    let idleSerializedScrollbackLines = -1;

    const idleSerializer = createIdleScrollbackSerializer({
      serialize: () => {
        const { data, ms, lines } = timedSerialize(serializeAddon);
        idleSerializedScrollbackLines = lines;
        if (import.meta.env.DEV || ms > 30) {
          // eslint-disable-next-line no-console
          console.info(
            `[codemux::terminal-serialize] sid=${sid.slice(0, 8)} ` +
              `trigger=idle serialize=${ms.toFixed(0)}ms bytes=${data.length}`,
          );
        }
        return data;
      },
      isAlternateBuffer: () => isAltScreen(term),
      isEnabled: () =>
        useSyncedSettingsStore.getState().settings.session_restore.enabled,
    });

    const resizeDisposable = term.onResize(() => idleSerializer.notifyResize());

    // `term.write` is async: the pump-side notifyOutput below fires when a
    // chunk is HANDED to xterm, but the parser can still hold unparsed
    // backlog when the 1s settle window elapses — the idle cache would latch
    // "clean" against a buffer that's still about to change. onWriteParsed
    // fires at most once per frame, after data parsing completes, and can
    // fire while writes are still pending — so while backlog remains, each
    // frame's parse slice refreshes lastOutputAt and the settle window can't
    // elapse mid-parse. The pair of hooks covers both boundaries:
    // written-but-not-yet-parsed (pump) and the parse tail (here).
    const writeParsedDisposable = term.onWriteParsed(() =>
      idleSerializer.notifyOutput(),
    );

    const buildFreshOrCached = (
      trigger: "unmount" | "close",
    ): ScrollbackPayload | null => {
      let fresh = idleSerializer.getFreshData();
      if (
        fresh !== null &&
        useSyncedSettingsStore.getState().settings.session_restore
          .scrollback_lines !== idleSerializedScrollbackLines
      ) {
        fresh = null;
      }
      const payload = buildScrollbackPayload({
        precomputedData: fresh?.data,
        trigger,
      });
      if (import.meta.env.DEV) {
        // eslint-disable-next-line no-console
        console.info(
          `[codemux::terminal-serialize] sid=${sid.slice(0, 8)} ` +
            `trigger=${trigger} reused=${fresh !== null} ` +
            `bytes=${payload?.data.length ?? 0}`,
        );
      }
      return payload;
    };

    const unregisterSerialize = registerTerminalForSerialize(sid, () =>
      buildFreshOrCached("close"),
    );

    uncacheTerminalScrollback(sid).catch(() => {});

    // ── Attach PTY session ──
    //
    // Mount cost on workspace switch was previously dominated by THREE
    // sequential awaited IPCs:
    //
    //   getTerminalScrollback  →  getTerminalStatus  →  attachPtyOutput
    //
    // Each round-trip is on the order of 5–30 ms on Linux WebKitGTK
    // (Tauri's IPC docs do not publish a number; per-call cost is
    // dominated by JSON encode/decode plus the WebKit→GTK→Rust hop).
    // With 2-3 terminals re-mounting on every workspace switch, that
    // stacks into the user-perceived 1-second hitch.
    //
    // Scrollback and status are independent reads — they can run in
    // parallel. The `attachPtyOutput` step must come AFTER scrollback
    // is ENQUEUED, otherwise live PTY output could interleave with the
    // historical bytes (xterm's parser is stateful, so byte order across
    // the boundary matters for the alt-screen / cursor state). Both feed
    // the same ordered write queue, so FIFO drain preserves that order
    // even though the writes are now throttled across macrotasks.
    //
    // Net: 3 sequential round-trips → 1 parallel pair + 1 = effectively
    // 2 round-trips per terminal on switch.
    let cancelled = false;
    let outputEpoch = 0;
    const mountOutputEpoch = outputEpoch;
    let restarting = false;
    let outputChannel: Channel<unknown> | null = null;
    let pendingOutputIpc: Promise<unknown> | undefined;
    const ownsOutput = (epoch: number) => !cancelled && epoch === outputEpoch;
    const releaseOutputChannel = () => {
      if (outputChannel) releaseRemoteChannel(outputChannel.id);
      outputChannel = null;
    };
    const attachStarted = performance.now();

    let flowPaused = false;
    const pump = createWritePump((data) => {
      term.write(data);
      idleSerializer.notifyOutput();
    }, {
      onHighWatermark: () => {
        flowPaused = true;
        const generation = attachedGenerationRef.current;
        if (generation == null) return;
        pausePtyOutput(sid, generation).catch((err) => {
          flowPaused = false;
          console.error(`[codemux] flow-control pause failed for ${sid}:`, err);
        });
      },
      onLowWatermark: () => {
        flowPaused = false;
        const generation = attachedGenerationRef.current;
        if (generation == null) return;
        resumePtyOutput(sid, generation).catch((err) => {
          console.error(`[codemux] flow-control resume failed for ${sid}:`, err);
        });
      },
    });

    const installOutputChannel = async (channel: Channel<unknown>, epoch: number): Promise<boolean> => {
      try {
        const generation = (await attachPtyOutput(sid, channel)) ?? null;
        if (!ownsOutput(epoch)) {
          if (generation != null && remoteViewHost() === host) {
            await detachPtyOutput(sid, generation).catch(console.error);
          }
          return false;
        }
        attachedSessionRef.current = sid;
        attachedGenerationRef.current = generation;
        if (flowPaused && generation != null) {
          pausePtyOutput(sid, generation).catch((err) => {
            flowPaused = false;
            console.error(`[codemux] flow-control pause failed for ${sid}:`, err);
          });
        }
      } catch (err) {
        if (!ownsOutput(epoch)) return false;
        releaseOutputChannel();
        updateStatusOverlay({
          session_id: sid,
          state: "failed",
          message: `Failed to attach terminal output: ${String(err)}`,
          exit_code: null,
        });
        return false;
      }

      return true;
    };

    const attachOutput = async (epoch: number): Promise<boolean> => {
      await pump.flush();
      if (!ownsOutput(epoch)) return false;
      await new Promise<void>(resolve => term.write("", resolve));
      if (!ownsOutput(epoch)) return false;
      do {
        pendingSizeSyncRef.current = false;
        if (mobileRef.current && !phoneControlRef.current) {
          const session = useAppStore.getState().appState?.terminal_sessions.find(s => s.session_id === sid);
          if (session) term.resize(Math.max(2, session.cols), Math.max(1, session.rows));
        } else if (visibleRef.current) {
          fitAddon.fit();
          if (term.cols > 0 && term.rows > 0) {
            pendingOutputIpc = resizePty(sid, term.cols, term.rows).catch(console.error);
            await pendingOutputIpc;
          }
        }
        if (!ownsOutput(epoch)) return false;
      } while (pendingSizeSyncRef.current);
      replayReadyRef.current = true;
      const channel = new Channel<unknown>((payload) => {
        if (!ownsOutput(epoch)) return;
        const bytes = extractBytes(payload);
        if (!bytes) return;
        if (statusRef.current.state === "migrating") {
          updateStatusOverlay({
            session_id: sid,
            state: "ready",
            message: null,
            exit_code: null,
          });
        }
        scanKittyProtocol(bytes);
        pump.enqueue(bytes);
      });
      outputChannel = channel;
      const attaching = installOutputChannel(channel, epoch);
      pendingOutputIpc = attaching;
      return attaching;
    };

    const showTerminalStatus = (status: TerminalStatusPayload) => {
      const session = useAppStore.getState().appState?.terminal_sessions.find(
        (session) => session.session_id === sid,
      );
      updateStatusOverlay(reconcileMountedStatus(status, session));
    };

    restartRef.current = async () => {
      if (cancelled || restarting || pendingRestarts.has(restartKey)) return;
      const observedStatus = statusRef.current;
      if (observedStatus.session_id !== sid || (observedStatus.state !== "exited" && observedStatus.state !== "failed")) {
        return;
      }
      restarting = true;
      const epoch = ++outputEpoch;
      const restartToken = observedStatus.restart_token;
      releaseOutputChannel();
      const generation = attachedGenerationRef.current;
      attachedSessionRef.current = null;
      attachedGenerationRef.current = null;
      replayReadyRef.current = false;
      pendingSizeSyncRef.current = false;
      flowPaused = false;
      kittyStackRef.current = [];
      kittyLevelRef.current = 0;
      updateStatusOverlay({
        session_id: sid,
        state: "starting",
        message: "Restarting shell…",
        exit_code: null,
      });
      const restart = (async () => {
        const statusAtClick = restartToken === undefined ? getTerminalStatus(sid).catch(() => null) : null;
        if (pendingOutputIpc) await pendingOutputIpc;
        if (remoteViewHost() !== host) return null;
        if (generation != null) await detachPtyOutput(sid, generation).catch(console.error);
        if (remoteViewHost() !== host) return null;

        let expectedToken = restartToken;
        if (statusAtClick) {
          const status = await statusAtClick;
          if (!status) throw new Error("Could not read terminal status");
          if (remoteViewHost() !== host) return null;
          if (status.state !== "exited" && status.state !== "failed") return false;
          expectedToken = status.restart_token;
        }
        if (!expectedToken) {
          throw new Error("Update Codemux on the host to restart this shell safely.");
        }
        const { appState } = useAppStore.getState();
        if (appState && !appState.terminal_sessions.some((session) => session.session_id === sid)) {
          return null;
        }
        return (await restartTerminalSession(sid, expectedToken)) !== false;
      })();
      pendingRestarts.set(restartKey, restart);
      try {
        let restarted: boolean | null;
        try {
          restarted = await restart;
        } catch (err) {
          if (!ownsOutput(epoch)) return;
          updateStatusOverlay({
            session_id: sid,
            state: "failed",
            message: `Failed to restart shell: ${String(err)}`,
            exit_code: null,
          });
          return;
        } finally {
          pendingRestarts.delete(restartKey);
        }
        if (restarted === null || !ownsOutput(epoch) || remoteViewHost() !== host) return;
        if (restarted) {
          pump.enqueue(
            new TextEncoder().encode("\r\n\x1b[2m── shell restarted ──\x1b[0m\r\n\r\n"),
          );
        } else {
          const status = await getTerminalStatus(sid).catch(() => null);
          if (!ownsOutput(epoch) || remoteViewHost() !== host) return;
          if (status) showTerminalStatus(status);
        }
        if (await attachOutput(epoch) && ownsOutput(epoch) && !mobileRef.current) term.focus();
      } finally {
        restarting = false;
      }
    };

    (async () => {
      const restart = pendingRestarts.get(restartKey);
      if (restart) {
        await restart.catch(() => {});
        if (!ownsOutput(mountOutputEpoch)) return;
      }
      const workspaceId = getSessionWorkspaceId(sid);
      const restoreEnabled = useSyncedSettingsStore.getState().settings.session_restore.enabled;
      const wantsScrollback = restoreEnabled && !!workspaceId && !!paneId;

      const [scrollbackResult, statusResult] = await Promise.allSettled([
        wantsScrollback
          ? getTerminalScrollback(workspaceId!, paneId!)
          : Promise.resolve(null),
        getTerminalStatus(sid),
      ]);
      if (!ownsOutput(mountOutputEpoch)) return;

      if (
        scrollbackResult.status === "fulfilled" &&
        scrollbackResult.value &&
        !cancelled
      ) {
        const scrollback = scrollbackResult.value;
        const { meta } = scrollback;
        if (meta.adapter_captures && Object.keys(meta.adapter_captures).length > 0) {
          restoredCapturesRef.current = meta.adapter_captures;
        }
        if (!meta.alternate_buffer && scrollback.data) {
          term.resize(Math.max(2, meta.cols || 80), Math.max(1, meta.rows || 24));
          pump.enqueueString(scrollback.data);
          pump.enqueue(
            new TextEncoder().encode(
              "\r\n\x1b[2m── session restored ──\x1b[0m\r\n\r\n",
            ),
          );
        }
      }

      if (statusResult.status === "fulfilled") {
        showTerminalStatus(statusResult.value);
      } else {
        updateStatusOverlay({
          session_id: sid,
          state: "failed",
          message: "Failed to read terminal status",
          exit_code: null,
        });
      }

      if (!(await attachOutput(mountOutputEpoch))) return;

      const elapsed = performance.now() - attachStarted;
      if (elapsed > 50) {
        // eslint-disable-next-line no-console
        console.info(
          `[codemux::terminal-mount] sid=${sid.slice(0, 8)} attach=${elapsed.toFixed(0)}ms`,
        );
      }
    })();

    const shellEl = shellRef.current;
    if (shellEl) {
      const observer = new ResizeObserver(() => {
        if (!visibleRef.current) return;
        if (resizeTimerRef.current !== null) {
          clearTimeout(resizeTimerRef.current);
        }
        resizeTimerRef.current = setTimeout(() => {
          resizeTimerRef.current = null;
          syncTerminalSize();
        }, 150);
      });
      observer.observe(shellEl);
      resizeObserverRef.current = observer;
    }

    const windowResize = () => {
      if (!visibleRef.current) return;
      if (windowResizeTimerRef.current) clearTimeout(windowResizeTimerRef.current);
      windowResizeTimerRef.current = setTimeout(() => {
        windowResizeTimerRef.current = null;
        syncTerminalSize();
      }, 100);
    };
    window.addEventListener("resize", windowResize);

    return () => {
      cancelled = true;
      releaseOutputChannel();

      const attachedGeneration = attachedGenerationRef.current;
      if (attachedSessionRef.current && attachedGeneration != null) {
        detachPtyOutput(attachedSessionRef.current, attachedGeneration).catch(
          console.error,
        );
      }
      attachedSessionRef.current = null;
      attachedGenerationRef.current = null;
      dataDisposable.dispose();
      dataDisposableRef.current = null;

      pump.cancel();

      if (flowPaused) {
        flowPaused = false;
        if (attachedGeneration != null) {
          resumePtyOutput(sid, attachedGeneration).catch(console.error);
        }
      }

      resizeDisposable.dispose();
      writeParsedDisposable.dispose();
      osc7Disposable.dispose();
      linkProviderDisposable.dispose();
      restartRef.current = null;
      setSearch(null);
      setFindOpen(false);

      containerEl.removeEventListener("input", blockNewline, true);
      blockNewlineRef.current = null;

      if (resizeTimerRef.current !== null) {
        clearTimeout(resizeTimerRef.current);
        resizeTimerRef.current = null;
      }
      if (windowResizeTimerRef.current !== null) {
        clearTimeout(windowResizeTimerRef.current);
        windowResizeTimerRef.current = null;
      }
      if (overlayHideTimerRef.current !== null) {
        clearTimeout(overlayHideTimerRef.current);
        overlayHideTimerRef.current = null;
      }

      resizeObserverRef.current?.disconnect();
      resizeObserverRef.current = null;

      window.removeEventListener("resize", windowResize);

      const restoreEnabled = useSyncedSettingsStore.getState().settings.session_restore.enabled;
      parkTeardown({
        sessionId: sid,
        run: () => {
          if (restoreEnabled) {
            const teardownStarted = startSubMeasure();
            const payload = buildFreshOrCached("unmount");
            endSubMeasure("terminal-teardown", teardownStarted);
            if (payload && payload.data) {
              cacheTerminalScrollback(payload).catch(() => {});
            }
          }

          idleSerializer.dispose();

          unregisterSerialize();
          // Dispose the WebGL addon before the terminal so its GPU context /
          // canvas is released deterministically (no leak across mounts). The
          // wrapped dispose unregisters it from xterm's addon manager, so the
          // following term.dispose() won't double-dispose it.
          webglAddon?.dispose();
          webglAddon = null;
          term.dispose();
        },
      });

      webglAddonRef.current = null;
      serializeAddonRef.current = null;
      fitAddonRef.current = null;
      kittyStackRef.current = [];
      kittyLevelRef.current = 0;
      termRef.current = null;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, reconnectEpoch]);

  useEffect(() => {
    if (termRef.current) termRef.current.options.theme = themeColorsToXtermTheme(syntaxTheme);
  }, [syntaxTheme]);

  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    if (!applyTerminalTypography(term, terminalFamily, typography.terminalSize)) return;
    const frame = requestAnimationFrame(() => {
      void syncTerminalSize();
    });
    return () => cancelAnimationFrame(frame);
  }, [syncTerminalSize, terminalFamily, typography.terminalSize]);

  useEffect(() => {
    if (focused && termRef.current && !mobileRef.current) {
      termRef.current.focus();
    }
  }, [focused, sessionId, reconnectEpoch]);

  useEffect(() => { void syncTerminalSize(); }, [phoneControl, mirrorSize?.cols, mirrorSize?.rows, syncTerminalSize]);

  useEffect(() => {
    const becameVisible = visible && !previousVisibilityRef.current;
    previousVisibilityRef.current = visible;
    if (!becameVisible) return;
    const frame = requestAnimationFrame(() => {
      void syncTerminalSize();
    });
    return () => cancelAnimationFrame(frame);
  }, [visible, syncTerminalSize]);

  const handleRestart = useCallback(() => {
    void restartRef.current?.();
  }, []);
  const handleCopyError = useCallback(async () => {
    if (await copyToClipboard(statusRef.current.message ?? "")) toast.success("Error copied");
    else toast.error(COPY_FAILED_MESSAGE);
  }, []);
  const handleClosePane = useCallback(() => {
    if (paneId) closePane(paneId).catch(console.error);
  }, [paneId]);
  const closeFind = useCallback(() => {
    search?.clearDecorations();
    termRef.current?.clearSelection();
    setFindOpen(false);
    termRef.current?.focus();
  }, [search]);

  return (
    <div className="flex h-full min-h-0 min-w-0 flex-col">
      {mobile && (
        <div className="mobile-terminal-keys" role="group" aria-label="Terminal controls">
          <button type="button" aria-label="Keyboard" onClick={() => termRef.current?.focus()}>
            <Keyboard size={19} aria-hidden />
          </button>
          <button
            type="button"
            aria-pressed={phoneControl}
            aria-label={phoneControl ? "Follow desktop size" : "Fit to phone"}
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => setPhoneControl((active) => !active)}
          >
            {phoneControl ? <Monitor size={16} aria-hidden /> : <Smartphone size={16} aria-hidden />}
            {phoneControl ? "Follow" : "Fit"}
          </button>
          <div className="mobile-terminal-shortcuts">
            {MOBILE_KEYS.map(([label, key]) => (
              <button
                type="button"
                key={label}
                onPointerDown={(event) => event.preventDefault()}
                onClick={() => writePtyInput(sessionId, key)}
              >
                {label}
              </button>
            ))}
          </div>
        </div>
      )}
    <div className="min-h-0 min-w-0 flex-1 overflow-auto">
    <div ref={shellRef} className="relative flex flex-1 w-full h-full min-w-0 min-h-0 bg-background" style={mobile && !phoneControl ? { minWidth: `${(mirrorSize?.cols ?? 80) * 9 + 16}px`, minHeight: `${(mirrorSize?.rows ?? 24) * 18 + 12}px` } : undefined}>
      <div
        ref={containerRef}
        className="block flex-1 w-full h-full min-w-0 min-h-0 overflow-hidden px-2 py-1.5 box-border [&_.xterm]:h-full [&_.xterm]:w-full [&_.xterm-viewport]:!bg-transparent"
      />
      <div
        ref={statusOverlayRef}
        className="terminal-overlay starting absolute inset-0 z-0 flex items-center justify-center p-6 bg-background"
        style={{ display: statusRef.current.state === "ready" ? "none" : "flex" }}
      >
        <div className="flex w-full max-w-[420px] flex-col gap-2.5">
          <div className="flex items-center gap-2">
            <div className="status-indicator relative flex size-4 shrink-0 items-center justify-center">
              <div className="spinner absolute inset-0.5 rounded-full border-[1.5px] border-line-strong border-t-foreground motion-safe:animate-spin" />
              <div className="warning hidden items-center justify-center" aria-hidden>
                <StatusSymbol status="failed" labelled={false} />
              </div>
              <div className="exited hidden" aria-hidden>
                <StatusSymbol status="idle" labelled={false} />
              </div>
            </div>
            <h2 className="text-body-lg font-semibold leading-tight text-foreground">
              Terminal starting
            </h2>
            <span className={EXIT_CHIP_CLASS} style={{ display: "none" }} />
          </div>
          <p className="break-words font-mono text-label leading-relaxed text-muted-foreground">
            {statusRef.current.message ?? "Waiting for shell status…"}
          </p>
          <div className="status-actions mt-1 items-center gap-1.5" style={{ display: "none" }}>
            <Button size="sm" className="status-restart" onClick={handleRestart}>
              <RotateCcw className="size-3.5" />
              <span className="status-restart-label">Restart shell</span>
            </Button>
            <Button size="sm" variant="ghost" className="status-copy" onClick={handleCopyError}>
              <Copy className="size-3.5" />
              Copy error
            </Button>
            {paneId && (
              <Button size="sm" variant="ghost" onClick={handleClosePane}>
                Close pane
              </Button>
            )}
          </div>
        </div>
      </div>
      {findOpen && search && (
        <TerminalFindBar search={search} focusToken={findToken} onClose={closeFind} />
      )}
      {linkConfirmDialog}
    </div>
    </div>
    </div>
  );
});
