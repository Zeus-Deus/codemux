import { remoteClientId } from "./client-view";
/**
 * Web-remote WebSocket transport.
 *
 * The single wire between a plain-browser Codemux UI and the desktop
 * app's embedded web-remote server. It owns:
 *
 *   - The ticket handshake: `POST /api/ws-ticket` (Bearer session token)
 *     yields a short-lived single-use ticket, then `GET /ws?ticket=…`
 *     upgrades to a socket. Session tokens never appear in a WS URL.
 *   - The invoke request/response map (`{t:"invoke"}` → `{t:"ok"|"err"}`,
 *     id-matched, out-of-order allowed).
 *   - Event subscriptions (`{t:"listen"}` / `{t:"unlisten"}`), re-sent in
 *     full after every reconnect.
 *   - Channel frame parsing — JSON `{t:"chan"}` bodies and the binary
 *     `[0x01][u32 BE cb][u64 BE idx][payload]` framing for PTY bytes —
 *     handed to the shim as `(callbackId, index, message)`.
 *   - Negotiated inbound compression: the client offers `compress=deflate`
 *     on the WS URL and, if the server takes it up, unwraps the
 *     `[0x02]`/`[0x03]` compressed envelopes back into ordinary text and
 *     binary frames (see `FrameInflater`).
 *   - Reconnect with exponential backoff (1s → 16s cap): re-issue a
 *     ticket, reopen, re-subscribe. In-flight invokes reject on the drop;
 *     the UI's own `get_app_state`-on-mount + snapshot events self-heal.
 *   - Liveness: a half-open socket (a phone waking from sleep, a dropped
 *     NAT mapping) never fires `onclose`, so the status would read
 *     "connected" while every call hangs. Any inbound frame proves the
 *     socket alive; after `IDLE_PROBE_MS` of silence, or when the page
 *     becomes visible or the browser comes back online, the transport sends
 *     a probe, and if nothing at all arrives within `PROBE_TIMEOUT_MS` it
 *     replaces the socket. While a real invoke is outstanding its response
 *     may be one large frame still downloading, which looks like silence,
 *     so the probe waits `BUSY_PROBE_TIMEOUT_MS` instead. Waking while a
 *     reconnect is backing off retries at once.
 *   - Attempt deadlines: a ticket request or socket open sent into a dead
 *     network (a phone switching networks mid-reconnect) can otherwise hang
 *     until the OS gives up minutes later. Each phase has its own deadline
 *     (`TICKET_TIMEOUT_MS`, `OPEN_TIMEOUT_MS`) that falls back into the
 *     normal backoff, and a wake event restarts an attempt that has been in
 *     flight for `STALE_ATTEMPT_MS`, since the network it started on may be
 *     gone.
 *
 * This protocol contract MUST match the Rust server exactly.
 */
import { Inflate } from "fflate";

export type ConnectionStatus = "connecting" | "connected" | "reconnecting";

/** Callbacks the transport fires into the shim. */
export interface TransportHooks {
  /** A channel body arrived (JSON `chan` frame or a binary frame). */
  onChannelMessage(callbackId: number, index: number, message: unknown): void;
  /** A backend event arrived for a subscribed event name. */
  onEvent(event: string, payload: unknown): void;
  /** Connection state changed (drives the reconnecting banner). */
  onStatusChange(status: ConnectionStatus): void;
  /** The current socket confirmed or lost permission to carry secrets. */
  onSecretSubmissionChange?(allowed: boolean): void;
  /** The session is no longer valid (revoked / rejected). */
  onUnauthorized(): void;
}

/**
 * The subset of the `WebSocket` API the transport uses. Declared as an
 * interface so tests can inject a scripted fake without a real socket.
 */
export interface WebSocketLike {
  binaryType: string;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: unknown) => void) | null;
  onclose: ((ev: { code?: number; reason?: string }) => void) | null;
  onerror: ((ev: unknown) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  /**
   * Optional: bytes arrived, even if no whole message has yet. The iroh
   * adapter fires it per chunk; a browser `WebSocket` has no such signal.
   * Counts as liveness, so a large frame still downloading isn't mistaken
   * for a dead socket.
   */
  onactivity?: (() => void) | null;
}

/** Injectable seams (defaults use the browser globals). */
export interface TransportDeps {
  fetchImpl?: typeof fetch;
  wsFactory?: (url: string) => WebSocketLike;
}

export interface TransportOptions {
  /** Server origin, e.g. `https://box.tailnet.ts.net` or `http://…:4377`. */
  baseUrl: string;
  /** Current session bearer token, or `null` (cookie fallback then). */
  getToken(): string | null;
  hooks: TransportHooks;
  deps?: TransportDeps;
}

/** Rejected-invoke / ticket errors carry a flag so the loop can decide
 *  between "retry with backoff" and "give up, session is dead". */
class UnauthorizedError extends Error {
  constructor() {
    super("web-remote: session unauthorized");
    this.name = "UnauthorizedError";
  }
}

const BASE_RECONNECT_MS = 1000;
const MAX_RECONNECT_MS = 16000;

/**
 * Invoke command used as the liveness probe. The server answers it inline
 * (`LIVENESS_PROBE_CMD` in `web_remote/server.rs`); an older server rejects
 * it as a disallowed command, and that `err` frame proves liveness just as
 * well. Browsers never expose the server's WS ping frames to page JS, and the
 * iroh path doesn't carry them, so a probe has to be an ordinary frame.
 */
const LIVENESS_PROBE_CMD = "__codemux_ping";
/** The server answers using the same per-socket policy as the secret command. */
const SECRET_SUBMISSION_PROBE_CMD = "__codemux_can_submit_secrets";

function canCarrySecrets(baseUrl: string): boolean {
  const { protocol, hostname } = new URL(baseUrl);
  if (protocol === "https:") return true;
  // Even a positive response over network HTTP would be untrustworthy.
  // Local HTTP still needs the host's explicit opt-in to receive secrets.
  return protocol === "http:"
    && (hostname === "localhost" || hostname === "[::1]" || /^127(?:\.\d{1,3}){3}$/.test(hostname));
}
/**
 * Silence after which the transport probes the socket. Together with
 * `PROBE_TIMEOUT_MS` and `LIVENESS_TICK_MS` this bounds how long an idle
 * socket can sit silently dead: at most 5 + 1 + 10 + 1 ≈ 17s after the last
 * frame, about 15s after it actually died. The cost is one ~60-byte probe and
 * reply per 5s of silence, which the server answers inline.
 */
const IDLE_PROBE_MS = 5_000;
/** How long a probe may go without any inbound frame before the socket is
 *  declared dead, when nothing else is awaiting a reply. Kept at 10s so a slow
 *  mobile link (multi-second RTT, a pushed event ahead of the reply) is not
 *  mistaken for a dead one. */
const PROBE_TIMEOUT_MS = 10_000;
/**
 * The same, while a real invoke is outstanding. Its reply can be one large
 * frame (a saved scrollback, a page of chat history) that a browser socket
 * only delivers once complete, and the probe's reply queues behind it, so a
 * slow link would otherwise be dropped mid-transfer, and the reconnect would
 * re-request the same payload. A browser socket reports no progress inside a
 * frame, so this can't be shortened without that false positive coming back;
 * the iroh path reports chunks (`onactivity`) and so sees progress sooner.
 */
const BUSY_PROBE_TIMEOUT_MS = 120_000;
/** Cadence of the idle/deadline check while a socket is open. */
const LIVENESS_TICK_MS = 1_000;
/** How long a ws-ticket request may take before the attempt is retried. */
const TICKET_TIMEOUT_MS = 8_000;
/** How long a new socket may take to open (over iroh: dial plus the
 *  desktop's `welcome`) before it is abandoned and the attempt retried. */
const OPEN_TIMEOUT_MS = 15_000;
/** A wake event restarts a connection attempt in flight at least this long. */
const STALE_ATTEMPT_MS = 3_000;

/** Minimum length of a binary channel frame: tag(1) + cb(4) + idx(8). */
const BINARY_HEADER_LEN = 13;
const BINARY_FRAME_TAG = 0x01;

interface ParsedBinaryFrame {
  callbackId: number;
  index: number;
  payload: Uint8Array;
}

/**
 * Decode a binary channel frame `[0x01][u32 BE cb][u64 BE idx][payload]`.
 * Returns `null` for anything that isn't a well-formed channel frame.
 * Exported for direct unit testing.
 */
export function parseBinaryChannelFrame(
  buffer: ArrayBuffer,
): ParsedBinaryFrame | null {
  if (buffer.byteLength < BINARY_HEADER_LEN) return null;
  const view = new DataView(buffer);
  if (view.getUint8(0) !== BINARY_FRAME_TAG) return null;
  const callbackId = view.getUint32(1, false);
  // u64 big-endian index read as hi*2^32 + lo. PTY indices stay well
  // under 2^53, so a JS number preserves ordering exactly.
  const hi = view.getUint32(5, false);
  const lo = view.getUint32(9, false);
  const index = hi * 2 ** 32 + lo;
  const payload = new Uint8Array(buffer, BINARY_HEADER_LEN);
  return { callbackId, index, payload };
}

/** Compressed envelopes: an inflated text frame / an inflated binary frame. */
const COMPRESSED_TEXT_TAG = 0x02;
const COMPRESSED_BINARY_TAG = 0x03;
/** Compressed envelope header: tag(1) + u32 BE uncompressed length. */
const COMPRESSED_HEADER_LEN = 5;

const textDecoder = new TextDecoder();

/**
 * Ceiling on a compressed envelope's declared uncompressed length. Matches the
 * 64 MiB inbound frame cap the server side enforces (tungstenite's default
 * message limit on `/ws`, and `iroh::MAX_FRAME_LEN` on the relay path), so no
 * legitimate frame can declare more. Without the check the declared `u32` is
 * attacker-supplied input to `new Uint8Array(…)`: 4 GiB would either throw a
 * `RangeError` straight out of `ws.onmessage` or balloon the tab's heap.
 */
const MAX_INFLATED_BYTES = 64 * 1024 * 1024;

/**
 * Per-connection raw-inflate stream for the server's compressed frames.
 *
 * tungstenite has no permessage-deflate, so compression is done at the
 * application level: the server runs ONE raw-deflate stream (32 KiB window)
 * per connection and sync-flushes after every message, which means the
 * `00 00 FF FF` boundary ships inside the frame and the sliding-window
 * dictionary carries into the next one (context takeover). Decoding is
 * therefore stateful — frames must be pushed in arrival order, and every
 * new connection starts from a fresh instance on both sides.
 *
 * A malformed frame desyncs that dictionary beyond repair (later frames would
 * inflate to garbage), so the first failure *poisons* the stream: the frame is
 * dropped, one line is logged, and `onPoison` fires. Dropping later frames
 * silently is not an option — a lost `ok`/`err` frame would hang its invoke
 * forever and a lost `0x03` PTY frame would stall the `Channel` reorder buffer
 * on the missing index — so the transport's `onPoison` closes the socket. That
 * rejects in-flight invokes, flips the status to reconnecting, and the
 * reconnect's `reset` gives both sides a fresh stream; any compressed frame
 * still in flight on the dying socket is dropped on the way. Plain text and
 * `0x01` binary frames never touch this stream.
 *
 * Exported for direct unit testing.
 */
export class FrameInflater {
  private stream: Inflate | null = null;
  private poisoned = false;

  /**
   * @param onPoison Fired once, on the failure that poisons the stream. The
   *   transport uses it to tear the socket down (see the class note); a bare
   *   `FrameInflater` under test can leave it out.
   */
  constructor(private readonly onPoison?: () => void) {}

  /**
   * Decode one `[tag][u32 BE uncompressed_len][deflate-raw bytes]` envelope
   * into the exact bytes the server compressed. Returns `null` for anything
   * malformed (already logged) — callers drop the frame; the poison escalation
   * takes care of getting the connection back to a decodable state.
   */
  decode(frame: ArrayBuffer): Uint8Array<ArrayBuffer> | null {
    if (this.poisoned) return null;
    if (frame.byteLength < COMPRESSED_HEADER_LEN) {
      this.poison("compressed frame is shorter than its header");
      return null;
    }
    const expected = new DataView(frame).getUint32(1, false);
    // Validate before allocating: see `MAX_INFLATED_BYTES`.
    if (expected > MAX_INFLATED_BYTES) {
      this.poison(
        `compressed frame declares ${expected} inflated bytes, above the ${MAX_INFLATED_BYTES} cap`,
      );
      return null;
    }
    const stream = (this.stream ??= new Inflate());
    try {
      // Belt and braces: the cap above already rules out a hostile length, and
      // an allocation failure here is caught rather than escaping `onmessage`
      // with the dictionary silently desynced.
      const out = new Uint8Array(expected);
      let written = 0;
      let overflowed = false;
      // `ondata` fires synchronously inside `push`, so arrival order is
      // preserved with no async hop. Each chunk is already a fresh allocation;
      // copying into `out` is what assembles one contiguous frame and enforces
      // the declared length.
      stream.ondata = (chunk) => {
        if (written + chunk.length > expected) {
          overflowed = true;
          return;
        }
        out.set(chunk, written);
        written += chunk.length;
      };
      stream.push(new Uint8Array(frame, COMPRESSED_HEADER_LEN));
      if (overflowed || written !== expected) {
        this.poison(
          `inflated length mismatch (declared ${expected}, got ${
            overflowed ? "more" : written
          })`,
        );
        return null;
      }
      return out;
    } catch (err) {
      this.poison(`inflate failed: ${String(err)}`);
      return null;
    }
  }

  /** Start over — the server opens a fresh deflate stream per connection. */
  reset(): void {
    this.stream = null;
    this.poisoned = false;
  }

  private poison(reason: string): void {
    this.poisoned = true;
    console.error(`[web-remote] ${reason}; reconnecting for a fresh stream`);
    this.onPoison?.();
  }
}

interface PendingInvoke {
  resolve(value: unknown): void;
  reject(reason: unknown): void;
  /** A liveness probe rather than a real command. */
  probe?: boolean;
}

export class RemoteTransport {
  private readonly baseUrl: string;
  private readonly getToken: () => string | null;
  private readonly hooks: TransportHooks;
  private readonly fetchImpl: typeof fetch;
  private readonly wsFactory: (url: string) => WebSocketLike;

  private ws: WebSocketLike | null = null;
  private socketOpen = false;
  private secretSubmissionAllowed = false;
  private closed = false;

  /** Inbound-compression state; reset for every socket (see `FrameInflater`). */
  private readonly inflater = new FrameInflater(() => this.dropPoisonedSocket());

  private nextInvokeId = 1;
  private readonly pending = new Map<number, PendingInvoke>();
  /** Active event subscriptions, re-sent on every (re)connect. */
  private readonly subscriptions = new Set<string>();

  private reconnectDelay = BASE_RECONNECT_MS;
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null;

  /** When the in-flight connection attempt started; `null` when none is. */
  private attemptStartedAt: number | null = null;
  /** Aborts the in-flight ws-ticket request. */
  private ticketAbort: AbortController | null = null;
  /** Deadline for the current socket to open. */
  private openTimer: ReturnType<typeof setTimeout> | null = null;

  /** When the open socket last delivered a frame (any frame). */
  private lastFrameAt = 0;
  /** Deadline of the outstanding liveness probe, if one is in flight. */
  private probeDeadline: number | null = null;
  private livenessTimer: ReturnType<typeof setInterval> | null = null;
  private wakeListening = false;

  private firstConnectResolve: (() => void) | null = null;
  private firstConnectReject: ((reason: unknown) => void) | null = null;
  private connectPromise: Promise<void> | null = null;
  private generation = 0;

  constructor(opts: TransportOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/+$/, "");
    this.getToken = opts.getToken;
    this.hooks = opts.hooks;
    this.fetchImpl = opts.deps?.fetchImpl ?? ((...a) => fetch(...a));
    this.wsFactory =
      opts.deps?.wsFactory ??
      ((url) => new WebSocket(url) as unknown as WebSocketLike);
  }

  /**
   * Open the socket. Resolves once the first connection is live; rejects
   * if the session is unauthorized or the transport is explicitly closed.
   * Transient failures keep retrying (the caller shows a connecting/waiting state).
   */
  connect(): Promise<void> {
    if (this.connectPromise) return this.connectPromise;
    this.closed = false;
    this.listenForWake(true);
    this.connectPromise = new Promise<void>((resolve, reject) => {
      this.firstConnectResolve = resolve;
      this.firstConnectReject = reject;
    });
    void this.attemptConnect();
    return this.connectPromise;
  }

  /** Tear down intentionally (no reconnect). */
  close(): void {
    this.closed = true;
    this.listenForWake(false);
    this.stopLiveness();
    this.abandonAttempt();
    const error = new Error("web-remote: connection closed");
    this.firstConnectReject?.(error);
    this.firstConnectReject = this.firstConnectResolve = null;
    this.connectPromise = null;
    for (const pending of this.pending.values()) pending.reject(error);
    this.pending.clear();
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    }
    this.socketOpen = false;
    this.setSecretSubmissionAllowed(false);
    this.detachSocket();
  }

  /** Send an invoke; reject immediately if the socket is down. */
  invoke(cmd: string, args: Record<string, unknown> = {}): Promise<unknown> {
    if (!this.socketOpen || !this.ws) {
      return Promise.reject(
        new Error(`web-remote: not connected (cannot invoke "${cmd}")`),
      );
    }
    if (cmd === "agent_secret_request_answer" && !this.secretSubmissionAllowed) {
      const answer = args.answer;
      if (!answer || typeof answer !== "object" || !("type" in answer) || answer.type !== "decline") {
        return Promise.reject("This connection cannot accept secrets.");
      }
    }
    const id = this.nextInvokeId++;
    return new Promise<unknown>((resolve, reject) => {
      this.pending.set(id, { resolve, reject });
      try {
        // JSON.stringify converts `Channel` args to "__CHANNEL__:<id>"
        // strings via their `toJSON`; the shim's transformCallback minted
        // those ids and holds the callbacks.
        this.ws!.send(JSON.stringify({ t: "invoke", id, cmd, args: { ...args, __remoteClientId: remoteClientId() } }));
      } catch (err) {
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  /** Register a backend event subscription (first subscriber only). */
  subscribe(event: string): void {
    if (this.subscriptions.has(event)) return;
    this.subscriptions.add(event);
    if (this.socketOpen && this.ws) {
      this.ws.send(JSON.stringify({ t: "listen", event }));
    }
  }

  /** Drop a backend event subscription (last subscriber only). */
  unsubscribe(event: string): void {
    if (!this.subscriptions.has(event)) return;
    this.subscriptions.delete(event);
    if (this.socketOpen && this.ws) {
      this.ws.send(JSON.stringify({ t: "unlisten", event }));
    }
  }

  // ── Internals ──────────────────────────────────────────────────────

  private async attemptConnect(): Promise<void> {
    if (this.closed) return;
    const generation = this.generation;
    this.attemptStartedAt = Date.now();
    let ticket: string;
    try {
      ticket = await this.fetchTicket();
    } catch (err) {
      // Closed while the ticket was in flight: a late 401 belongs to a torn
      // down attempt (e.g. a withdrawn pairing), not to whatever session the
      // caller holds now, so it must not trigger the unauthorized hook.
      if (this.closed || generation !== this.generation) return;
      if (err instanceof UnauthorizedError) {
        this.closed = true;
        this.firstConnectReject?.(err);
        this.firstConnectReject = this.firstConnectResolve = null;
        this.connectPromise = null;
        this.hooks.onUnauthorized();
        return;
      }
      this.scheduleReconnect();
      return;
    }
    if (this.closed || generation !== this.generation) return;

    let ws: WebSocketLike;
    try {
      ws = this.wsFactory(this.wsUrl(ticket));
    } catch {
      this.scheduleReconnect();
      return;
    }
    // A fresh socket means a fresh server-side deflate stream.
    this.inflater.reset();
    ws.binaryType = "arraybuffer";
    ws.onopen = () => this.handleOpen();
    ws.onmessage = (ev) => {
      // Once a replacement is installed, the old socket cannot answer its
      // invokes, including capability queries.
      if (!this.ws || this.ws === ws) this.handleMessage(ev.data);
    };
    ws.onactivity = () => this.noteActivity();
    ws.onclose = () => this.handleClose();
    ws.onerror = () => {
      /* an `onclose` always follows — reconnect is driven from there */
    };
    this.ws = ws;
    this.openTimer = setTimeout(() => {
      this.openTimer = null;
      if (this.ws !== ws || this.socketOpen) return;
      console.warn("[web-remote] connection attempt timed out; retrying");
      this.replaceSocket();
    }, OPEN_TIMEOUT_MS);
  }

  /**
   * Fetch a ws-ticket, giving up after `TICKET_TIMEOUT_MS`. The request is
   * aborted, and also raced against the deadline, because an injected
   * `fetchImpl` (the iroh grant minter) may not honour the signal.
   */
  private async fetchTicket(): Promise<string> {
    const abort = new AbortController();
    this.ticketAbort = abort;
    const timer = setTimeout(() => abort.abort(), TICKET_TIMEOUT_MS);
    const aborted = new Promise<never>((_, reject) => {
      abort.signal.addEventListener(
        "abort",
        () => reject(new Error("web-remote: ws-ticket request timed out")),
        { once: true },
      );
    });
    try {
      return await Promise.race([this.requestTicket(abort.signal), aborted]);
    } finally {
      clearTimeout(timer);
      if (this.ticketAbort === abort) this.ticketAbort = null;
    }
  }

  private async requestTicket(signal: AbortSignal): Promise<string> {
    const token = this.getToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await this.fetchImpl(`${this.baseUrl}/api/ws-ticket`, {
      method: "POST",
      headers,
      credentials: "include",
      signal,
    });
    // 401 → the session is gone (revoked / invalid). 403 → valid but not
    // yet approved: transient, keep polling until the desktop approves.
    if (res.status === 401) throw new UnauthorizedError();
    if (!res.ok) throw new Error(`web-remote: ws-ticket failed (${res.status})`);
    const body = (await res.json()) as { ticket?: unknown };
    if (typeof body.ticket !== "string" || body.ticket.length === 0) {
      throw new Error("web-remote: ws-ticket response missing ticket");
    }
    return body.ticket;
  }

  private wsUrl(ticket: string): string {
    const wsBase = this.baseUrl.replace(/^http/i, "ws");
    // `compress=deflate` *offers* application-level compression; its mere
    // presence is the whole negotiation. A server that doesn't know the
    // param just never sends `0x02`/`0x03` frames, so an older desktop keeps
    // working untouched. C→S frames are never compressed.
    return `${wsBase}/ws?ticket=${encodeURIComponent(ticket)}&compress=deflate`;
  }

  private handleOpen(): void {
    this.socketOpen = true;
    this.clearOpenTimer();
    this.attemptStartedAt = null;
    this.reconnectDelay = BASE_RECONNECT_MS;
    this.startLiveness();
    // Re-send every active subscription so the server re-registers its
    // `listen_any` hooks for this fresh socket.
    for (const event of this.subscriptions) {
      this.ws?.send(JSON.stringify({ t: "listen", event }));
    }
    const ws = this.ws;
    if (ws && this.hooks.onSecretSubmissionChange && canCarrySecrets(this.baseUrl)) {
      void this.invoke(SECRET_SUBMISSION_PROBE_CMD).then((allowed) => {
        if (allowed === true && this.ws === ws && this.socketOpen) {
          this.setSecretSubmissionAllowed(true);
        }
      }).catch(() => {
        // Hosts without this capability stay locked, including during upgrades.
      });
    }
    this.hooks.onStatusChange("connected");
    if (this.firstConnectResolve) {
      this.firstConnectResolve();
      this.firstConnectResolve = this.firstConnectReject = null;
    }
  }

  private handleClose(): void {
    const wasOpen = this.socketOpen;
    this.socketOpen = false;
    this.setSecretSubmissionAllowed(false);
    this.ws = null;
    this.clearOpenTimer();
    this.stopLiveness();
    // Reject in-flight invokes — their responses will never arrive.
    if (this.pending.size > 0) {
      const err = new Error("web-remote: connection lost");
      for (const p of this.pending.values()) p.reject(err);
      this.pending.clear();
    }
    if (this.closed) return;
    if (wasOpen) this.hooks.onStatusChange("reconnecting");
    this.scheduleReconnect();
  }

  private setSecretSubmissionAllowed(allowed: boolean): void {
    if (allowed === this.secretSubmissionAllowed) return;
    this.secretSubmissionAllowed = allowed;
    this.hooks.onSecretSubmissionChange?.(allowed);
  }

  /**
   * The inflate stream desynced, so nothing else on this socket can be
   * trusted or even parsed. Close it and let the normal drop path do the
   * recovery: `handleClose` rejects in-flight invokes (a dropped `ok`/`err`
   * frame would otherwise hang forever — there is no invoke timeout), reports
   * `reconnecting`, and schedules the reconnect whose `attemptConnect` resets
   * the inflater against the server's fresh deflate stream.
   */
  private dropPoisonedSocket(): void {
    try {
      this.ws?.close();
    } catch {
      /* already gone — `handleClose` still runs, or already ran */
    }
  }

  // ── Liveness ──────────────────────────────────────────────────────

  private startLiveness(): void {
    this.stopLiveness();
    this.lastFrameAt = Date.now();
    this.livenessTimer = setInterval(() => this.checkLiveness(), LIVENESS_TICK_MS);
  }

  private stopLiveness(): void {
    if (this.livenessTimer !== null) {
      clearInterval(this.livenessTimer);
      this.livenessTimer = null;
    }
    this.probeDeadline = null;
  }

  private checkLiveness(): void {
    if (!this.socketOpen) return;
    const now = Date.now();
    if (this.probeDeadline !== null) {
      if (now >= this.probeDeadline) this.replaceDeadSocket();
      return;
    }
    if (now - this.lastFrameAt >= IDLE_PROBE_MS) this.sendProbe();
  }

  /** Ask the server for a reply. Only the arrival of *some* frame matters
   *  (see `handleMessage`), so the reply itself is discarded. */
  private sendProbe(): void {
    if (!this.socketOpen || !this.ws || this.probeDeadline !== null) return;
    let busy = false;
    for (const p of this.pending.values()) if (!p.probe) busy = true;
    this.probeDeadline = Date.now() + (busy ? BUSY_PROBE_TIMEOUT_MS : PROBE_TIMEOUT_MS);
    const id = this.nextInvokeId++;
    this.pending.set(id, { resolve: () => {}, reject: () => {}, probe: true });
    try {
      this.ws.send(JSON.stringify({ t: "invoke", id, cmd: LIVENESS_PROBE_CMD, args: {} }));
    } catch {
      /* the deadline check replaces the socket */
    }
  }

  /**
   * The socket stopped delivering anything. A half-open socket's `close()`
   * may not fire `onclose` for minutes, so detach from it and run the drop
   * path directly: reject in-flight invokes, report `reconnecting`, reconnect.
   */
  private replaceDeadSocket(): void {
    if (!this.ws) return;
    console.warn("[web-remote] connection stopped responding; reconnecting");
    this.replaceSocket();
  }

  /** Detach from the current socket and run the drop path, which schedules
   *  the reconnect. Shared by the liveness and open-deadline checks. */
  private replaceSocket(): void {
    if (this.detachSocket()) this.handleClose();
  }

  /** Silence and close the current socket so none of its late callbacks
   *  reach the transport. Returns whether there was one. */
  private detachSocket(): boolean {
    const ws = this.ws;
    if (!ws) return false;
    this.ws = null;
    ws.onopen = ws.onclose = ws.onerror = ws.onmessage = ws.onactivity = null;
    try {
      ws.close();
    } catch {
      /* already gone */
    }
    return true;
  }

  /** Cancel the in-flight connection attempt, if any. Bumping the generation
   *  makes a late ticket from it a no-op; the caller decides what's next. */
  private abandonAttempt(): void {
    this.generation += 1;
    this.attemptStartedAt = null;
    this.ticketAbort?.abort();
    this.ticketAbort = null;
    this.clearOpenTimer();
  }

  private clearOpenTimer(): void {
    if (this.openTimer !== null) {
      clearTimeout(this.openTimer);
      this.openTimer = null;
    }
  }

  /** Page shown again or network back: check the socket now, skip the rest
   *  of a reconnect backoff, or restart an attempt that may have started on
   *  a network that's gone. */
  private readonly handleWake = (): void => {
    if (this.closed) return;
    if (typeof document !== "undefined" && document.visibilityState === "hidden") return;
    if (this.socketOpen) {
      this.sendProbe();
      return;
    }
    if (this.reconnectTimer !== null) {
      clearTimeout(this.reconnectTimer);
      this.reconnectTimer = null;
    } else if (
      this.attemptStartedAt !== null &&
      Date.now() - this.attemptStartedAt >= STALE_ATTEMPT_MS
    ) {
      this.abandonAttempt();
      this.detachSocket();
    } else {
      return;
    }
    this.reconnectDelay = BASE_RECONNECT_MS;
    void this.attemptConnect();
  };

  private listenForWake(on: boolean): void {
    if (on === this.wakeListening || typeof window === "undefined") return;
    this.wakeListening = on;
    if (on) {
      document.addEventListener("visibilitychange", this.handleWake);
      window.addEventListener("online", this.handleWake);
      window.addEventListener("pageshow", this.handleRestore);
    } else {
      document.removeEventListener("visibilitychange", this.handleWake);
      window.removeEventListener("online", this.handleWake);
      window.removeEventListener("pageshow", this.handleRestore);
    }
  }

  private readonly handleRestore = (event: PageTransitionEvent): void => {
    // A cached page can resume with its old socket but no visibility change.
    if (event.persisted) this.handleWake();
  };

  private scheduleReconnect(): void {
    this.attemptStartedAt = null;
    if (this.closed || this.reconnectTimer !== null) return;
    const delay = this.reconnectDelay;
    this.reconnectDelay = Math.min(this.reconnectDelay * 2, MAX_RECONNECT_MS);
    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null;
      void this.attemptConnect();
    }, delay);
  }

  /** Both transports (WS and iroh) surface strings and `ArrayBuffer`s here. */
  /** Any frame (or, on iroh, any bytes) proves the socket alive, even when
   *  it's traffic queued ahead of a probe's reply. */
  private noteActivity(): void {
    this.lastFrameAt = Date.now();
    this.probeDeadline = null;
  }

  private handleMessage(data: unknown): void {
    this.noteActivity();
    if (data instanceof ArrayBuffer) {
      this.handleBinaryMessage(data);
      return;
    }
    if (typeof data !== "string") return;
    this.handleTextMessage(data);
  }

  /**
   * Route a binary message: the plain `[0x01]` channel framing, or a
   * compressed envelope that unwraps to a text or binary frame and is then
   * handled exactly as if it had arrived in that uncompressed shape.
   */
  private handleBinaryMessage(buffer: ArrayBuffer): void {
    if (buffer.byteLength > 0) {
      const tag = new DataView(buffer).getUint8(0);
      if (tag === COMPRESSED_TEXT_TAG) {
        const inflated = this.inflater.decode(buffer);
        if (inflated) this.handleTextMessage(textDecoder.decode(inflated));
        return;
      }
      if (tag === COMPRESSED_BINARY_TAG) {
        // Inflates to a whole binary frame, `0x01` tag included.
        const inflated = this.inflater.decode(buffer);
        if (inflated) this.deliverBinaryChannelFrame(inflated.buffer);
        return;
      }
    }
    this.deliverBinaryChannelFrame(buffer);
  }

  private deliverBinaryChannelFrame(buffer: ArrayBuffer): void {
    const frame = parseBinaryChannelFrame(buffer);
    if (frame) {
      this.hooks.onChannelMessage(frame.callbackId, frame.index, frame.payload);
    }
  }

  private handleTextMessage(data: string): void {
    let msg: {
      t?: string;
      id?: number;
      data?: unknown;
      error?: unknown;
      event?: string;
      payload?: unknown;
      ch?: number;
      idx?: number;
    };
    try {
      msg = JSON.parse(data);
    } catch {
      return;
    }
    switch (msg.t) {
      case "ok": {
        const p = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
        if (p && msg.id !== undefined) {
          this.pending.delete(msg.id);
          p.resolve(msg.data);
        }
        return;
      }
      case "err": {
        const p = msg.id !== undefined ? this.pending.get(msg.id) : undefined;
        if (p && msg.id !== undefined) {
          this.pending.delete(msg.id);
          p.reject(msg.error);
        }
        return;
      }
      case "event":
        if (typeof msg.event === "string") {
          this.hooks.onEvent(msg.event, msg.payload);
        }
        return;
      case "chan":
        if (typeof msg.ch === "number" && typeof msg.idx === "number") {
          this.hooks.onChannelMessage(msg.ch, msg.idx, msg.data);
        }
        return;
      default:
        return;
    }
  }
}
