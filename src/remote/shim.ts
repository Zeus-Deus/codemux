import { remoteViewHost } from "./client-view";
import { setRemoteViewHost } from "./client-view";
import {
  RemoteTransport,
  type ConnectionStatus,
  type TransportDeps,
} from "./transport";
import type { SnapshotSeed } from "./snapshot-seed";
import { useRemoteConnectionStore } from "./remote-connection-store";

type RawCallback = (payload: unknown) => void;
type Args = Record<string, unknown>;

const APP_STATE_COMMAND = "get_app_state";
const PTY_ATTACH_COMMAND = "attach_pty_output";
const APP_STATE_EVENT = "app-state-changed";

function parseOpenerUrl(value: unknown): URL | undefined {
  if (typeof value !== "string" || !/^(?:https?:\/\/|mailto:|tel:)/i.test(value)) return;
  try {
    return new URL(value);
  } catch {
    return undefined;
  }
}

export interface InstallShimOptions {
  viewHost?: string;
  baseUrl: string;
  getToken(): string | null;
  appVersion?: string | null;
  onStatusChange?(status: ConnectionStatus): void;
  onUnauthorized?(): void;
  deps?: TransportDeps;
  fetchSnapshot?(): Promise<SnapshotSeed | null>;
}

const MISS = Symbol("web-remote-miss");

export interface ShimHandle {
  transport: RemoteTransport;
}

export function installShim(options: InstallShimOptions): ShimHandle {
  setRemoteViewHost(options.viewHost ?? options.baseUrl);
  const callbacks = new Map<number, { fn: RawCallback; once: boolean }>();
  let nextCallbackId = 1;

  const eventListeners = new Map<string, Map<number, number>>();
  let nextEventId = 1;
  const eventRefcount = new Map<string, number>();

  const appVersion = options.appVersion ?? "0.0.0";

  const seedPromise: Promise<SnapshotSeed | null> = options.fetchSnapshot
    ? options.fetchSnapshot()
    : Promise.resolve(null);
  let seedValue: SnapshotSeed | null = null;
  let seedSettled = false;
  let seedConsumed = false;
  let wsAppStateSeq = 0;
  let connectedCount = 0;
  let ptyAttachTail: Promise<unknown> | null = null;

  void seedPromise.then(
    (v) => {
      seedValue = v ?? null;
      seedSettled = true;
    },
    () => {
      seedSettled = true;
    },
  );

  const transport = new RemoteTransport({
    baseUrl: options.baseUrl,
    getToken: options.getToken,
    deps: options.deps,
    hooks: {
      onChannelMessage: dispatchChannel,
      onEvent: (event, payload) => {
        if (event === APP_STATE_EVENT) wsAppStateSeq += 1;
        dispatchEvent(event, payload);
      },
      onStatusChange: handleStatusChange,
      onSecretSubmissionChange: (canSubmitSecrets) => {
        if (win.__TAURI_INTERNALS__ === internals) {
          useRemoteConnectionStore.setState({ canSubmitSecrets });
        }
      },
      onUnauthorized: () => options.onUnauthorized?.(),
    },
  });

  function handleStatusChange(status: ConnectionStatus): void {
    if (status === "connected") {
      connectedCount += 1;
      if (connectedCount > 1) reseedOnReconnect();
    }
    options.onStatusChange?.(status);
  }

  function reseedOnReconnect(): void {
    if (!options.fetchSnapshot) return;
    const seqAtKickoff = wsAppStateSeq;
    void options.fetchSnapshot().then(
      (seed) => {
        if (seed != null && wsAppStateSeq === seqAtKickoff) {
          dispatchEvent(APP_STATE_EVENT, seed);
        }
      },
      () => {
        /* refetch failed — the resumed WS events self-heal the view */
      },
    );
  }

  function transformCallback(fn: RawCallback, once = false): number {
    const id = nextCallbackId++;
    callbacks.set(id, { fn, once });
    return id;
  }

  function dispatchChannel(
    callbackId: number,
    index: number,
    message: unknown,
  ): void {
    const cb = callbacks.get(callbackId);
    if (!cb) return;
    try {
      cb.fn({ index, message } as unknown as never);
    } catch (err) {
      console.error("[web-remote] channel dispatch threw:", err);
    }
  }

  function dispatchEvent(event: string, payload: unknown): void {
    const map = eventListeners.get(event);
    if (!map) return;
    for (const [eventId, callbackId] of [...map.entries()]) {
      const cb = callbacks.get(callbackId);
      if (!cb) continue;
      try {
        cb.fn({ event, id: eventId, payload } as unknown as never);
      } catch (err) {
        console.error(`[web-remote] listener for "${event}" threw:`, err);
      }
      if (cb.once) removeListener(event, eventId);
    }
  }

  function registerListener(event: string, callbackId: number): number {
    const eventId = nextEventId++;
    let map = eventListeners.get(event);
    if (!map) {
      map = new Map();
      eventListeners.set(event, map);
    }
    map.set(eventId, callbackId);
    const next = (eventRefcount.get(event) ?? 0) + 1;
    eventRefcount.set(event, next);
    if (next === 1) transport.subscribe(event);
    return eventId;
  }

  function removeListener(event: string, eventId: number): void {
    const map = eventListeners.get(event);
    const callbackId = map?.get(eventId);
    if (!map || callbackId === undefined) return;
    callbacks.delete(callbackId);
    map.delete(eventId);
    if (map.size === 0) eventListeners.delete(event);
    const next = (eventRefcount.get(event) ?? 1) - 1;
    if (next <= 0) {
      eventRefcount.delete(event);
      transport.unsubscribe(event);
    } else {
      eventRefcount.set(event, next);
    }
  }

  function routePlugin(cmd: string, args: Args): unknown {
    if (cmd === "plugin:event|listen") {
      return registerListener(args.event as string, args.handler as number);
    }
    if (cmd === "plugin:event|unlisten") {
      removeListener(args.event as string, args.eventId as number);
      return undefined;
    }
    if (cmd === "plugin:event|emit" || cmd === "plugin:event|emit_to") {
      dispatchEvent(args.event as string, args.payload);
      return undefined;
    }

    if (cmd === "plugin:opener|open_url") {
      const url = parseOpenerUrl(args.url);
      if (!url) throw new Error("This URL cannot be opened in the remote client");
      window.open(url.href, "_blank", "noopener,noreferrer");
      return undefined;
    }
    if (cmd.startsWith("plugin:opener|")) return undefined;

    if (cmd.startsWith("plugin:window|") || cmd.startsWith("plugin:webview")) {
      if (cmd.endsWith("|scale_factor")) return 1;
      if (cmd.endsWith("|theme")) return "dark";
      if (/\|is_/.test(cmd)) return false;
      return undefined;
    }

    if (cmd === "plugin:app|version") return appVersion;
    if (cmd === "plugin:app|name") return "Codemux";
    if (cmd === "plugin:app|tauri_version") return "2.0.0";
    if (cmd.startsWith("plugin:app|")) return undefined;

    if (cmd.startsWith("plugin:updater|")) return null;
    if (cmd.startsWith("plugin:process|")) return null;
    if (cmd.startsWith("plugin:dialog|")) return null;

    if (cmd.startsWith("plugin:")) {
      console.warn(`[web-remote] unhandled plugin command: ${cmd}`);
      return undefined;
    }

    return MISS;
  }

  async function invoke(cmd: string, args: Args = {}): Promise<unknown> {
    if ((cmd === "db_set_ui_state" || cmd === "db_get_ui_state") && typeof args.key === "string") {
      const key = `codemux.remote.ui:${remoteViewHost()}:${args.key}`;
      try {
        if (cmd === "db_set_ui_state") { localStorage.setItem(key, String(args.value)); return undefined; }
        const value = localStorage.getItem(key);
        if (value !== null) return value;
      } catch {
        if (cmd === "db_set_ui_state") return undefined;
      }
    }
    const local = routePlugin(cmd, args);
    if (local !== MISS) return local;
    if (cmd === APP_STATE_COMMAND && !seedConsumed) {
      seedConsumed = true;
      if (seedSettled && seedValue != null && wsAppStateSeq === 0) {
        return seedValue;
      }
    }
    if (cmd === PTY_ATTACH_COMMAND) {
      const attach = ptyAttachTail
        ? ptyAttachTail.then(() => transport.invoke(cmd, args))
        : transport.invoke(cmd, args);
      const tail = attach.catch(() => undefined);
      ptyAttachTail = tail;
      void tail.then(() => {
        if (ptyAttachTail === tail) ptyAttachTail = null;
      });
      return attach;
    }
    return transport.invoke(cmd, args);
  }

  const internals = {
    invoke,
    transformCallback,
    unregisterCallback: (id: number) => callbacks.delete(id),
    convertFileSrc: (filePath: string) =>
      `${options.baseUrl.replace(/\/+$/, "")}/api/assets?path=${encodeURIComponent(
        filePath,
      )}`,
    metadata: {
      currentWindow: { label: "main" },
      currentWebview: { label: "main", windowLabel: "main" },
    },
  };

  const win = window as unknown as {
    __TAURI_INTERNALS__: typeof internals;
    __TAURI_EVENT_PLUGIN_INTERNALS__: {
      unregisterListener: (event: string, eventId: number) => void;
    };
    __CODEMUX_REMOTE__: boolean;
  };
  win.__TAURI_INTERNALS__ = internals;
  useRemoteConnectionStore.setState({ canSubmitSecrets: false });
  win.__TAURI_EVENT_PLUGIN_INTERNALS__ = { unregisterListener: removeListener };
  win.__CODEMUX_REMOTE__ = true;

  return { transport };
}
