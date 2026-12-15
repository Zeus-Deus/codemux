/**
 * Web-remote pre-app bootstrap.
 *
 * Runs before React mounts the real app (awaited from `main.tsx`). It:
 *   1. Consumes a `#pair=<token>` deep-link if present — POSTs
 *      `/api/pair`, stores the returned session in `localStorage`, and
 *      strips the token from the URL so a refresh/screenshot can't leak it.
 *   2. Ensures a valid session exists, prompting with a minimal, self-
 *      contained pairing screen (paste link/code) when it doesn't.
 *   3. Installs the WebSocket shim, connects the transport, and — on the
 *      first live connection — returns so `main.tsx` can mount the app.
 *   4. Handles approval mode: a `{approved:false}` pairing shows a
 *      "waiting for approval" state while the transport polls for a
 *      ticket (granted once the desktop approves). The browser can cancel,
 *      gives up after `APPROVAL_TIMEOUT_MS`, and says so when declined.
 *
 * The pairing UI depends on nothing from the app itself (no stores, no
 * app components) so it can render standalone. It matches the app's dark
 * aesthetic via the shared CSS custom properties.
 */
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import React from "react";
import { installShim } from "./shim";
import type { ConnectionStatus } from "./transport";
import { fetchSnapshot } from "./snapshot-seed";
import { useRemoteConnectionStore } from "./remote-connection-store";
import {
  clearSession,
  deriveDeviceName,
  loadSession,
  storeSession,
  type RemoteSession,
} from "./session";
import {
  fetchServerInfo,
  initialAuthMode,
  pairAccount,
  resolveAuthMethods,
  type AuthMethods,
} from "./account-pair";
import { isHostedOrigin } from "./hosted";
import { bootstrapHosted } from "./hosted-bootstrap";
import {
  BootstrapOverlay,
  bootstrapColors,
  cardStyle,
  errorStyle,
  inputStyle,
  overlayStyle,
  primaryButtonStyle,
  switchLinkStyle,
} from "./bootstrap-ui";

interface PairResult {
  session: RemoteSession;
  approved: boolean;
}

// ── HTTP helpers ────────────────────────────────────────────────────

async function pairDevice(baseUrl: string, token: string): Promise<PairResult> {
  const res = await fetch(`${baseUrl}/api/pair`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    body: JSON.stringify({ token, device_name: deriveDeviceName() }),
  });
  if (!res.ok) {
    // The server answers with machine codes (`invalid_or_expired_token`,
    // `rate_limited`, `origin_mismatch`), not user-facing copy, so map the
    // known statuses to a clear message. A server-provided string is only
    // surfaced when it reads as prose (contains whitespace) — e.g. a 500's
    // underlying error — so a raw code never clobbers the friendly message.
    let message: string;
    if (res.status === 429) {
      message = "Too many attempts. Wait a minute and try again.";
    } else if (res.status === 401 || res.status === 404) {
      message = "That pairing code is invalid or has expired.";
    } else if (res.status === 403) {
      message = "This device isn't allowed to pair from here.";
    } else {
      message = `Pairing failed (${res.status}).`;
      try {
        const body = (await res.json()) as { error?: unknown };
        if (typeof body.error === "string" && /\s/.test(body.error)) {
          message = body.error;
        }
      } catch {
        /* non-JSON error body — keep the status-derived message */
      }
    }
    throw new Error(message);
  }
  const body = (await res.json()) as {
    session_id?: unknown;
    session_token?: unknown;
    approved?: unknown;
  };
  if (typeof body.session_id !== "string" || typeof body.session_token !== "string") {
    throw new Error("The pairing response was incomplete.");
  }
  const session: RemoteSession = {
    sessionId: body.session_id,
    sessionToken: body.session_token,
  };
  storeSession(session);
  // Missing/undefined `approved` means approval mode is off → treat as
  // approved; only an explicit `false` is a pending approval.
  return { session, approved: body.approved !== false };
}

/**
 * Withdraw this browser's request for approval, so the desktop stops asking
 * about a browser that cancelled or gave up. Resolves `true` when the desktop
 * approved it in the meantime (the next ticket poll connects), `false` once
 * it is withdrawn or when the desktop can't be reached.
 */
async function withdrawPairing(baseUrl: string, token: string): Promise<boolean> {
  try {
    const res = await fetch(`${baseUrl}/api/withdraw`, {
      method: "POST",
      headers: { Authorization: `Bearer ${token}` },
      signal: AbortSignal.timeout(5_000),
    });
    if (!res.ok) return false;
    const body = (await res.json()) as { approved?: unknown };
    return body.approved === true;
  } catch {
    return false;
  }
}

// ── URL / token parsing ─────────────────────────────────────────────

function readPairToken(): string | null {
  const hash = window.location.hash || "";
  const match = /(?:^#|[#&])pair=([^&]+)/.exec(hash);
  return match ? safeDecode(match[1]) : null;
}

function clearPairFragment(): void {
  const url = window.location.pathname + window.location.search;
  window.history.replaceState(null, "", url);
}

function safeDecode(value: string): string {
  try {
    return decodeURIComponent(value);
  } catch {
    return value;
  }
}

/** Accept either a bare code or a full pairing link (…#pair=<token>). */
function extractToken(raw: string): string {
  const s = raw.trim();
  const idx = s.indexOf("pair=");
  if (idx >= 0) {
    const rest = s.slice(idx + "pair=".length).split(/[&\s]/)[0];
    return safeDecode(rest);
  }
  return s;
}

/** The account (email + password) sign-in form. Derives the AuthSecret in the
 *  browser and POSTs it to the desktop's `/api/pair-account`; the raw password
 *  never leaves this page. */
function AccountForm(props: {
  baseUrl: string;
  notice: string | null;
  onPaired(result: PairResult): void;
  onUseCode: (() => void) | null;
}): React.ReactElement {
  const mobile = useMobileLayout();
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(props.notice);

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    if (!email.trim() || !password) {
      setError("Enter your email and password.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await pairAccount(props.baseUrl, email, password);
      props.onPaired(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Sign-in failed.");
      setBusy(false);
    }
  }

  return (
    <form style={cardStyle} onSubmit={submit}>
      <div
        style={{ fontSize: 17, fontWeight: 600, letterSpacing: "-0.01em", marginBottom: 6 }}
      >
        Sign in with your Codemux account
      </div>
      <div
        style={{
          fontSize: "var(--connect-text, 13px)",
          lineHeight: 1.5,
          color: bootstrapColors.mutedForeground,
          marginBottom: 18,
        }}
      >
        Use the same Codemux account this desktop is signed into. Your password
        is stretched on this device and never sent as-is.
      </div>
      <input
        type="email"
        value={email}
        autoFocus={!mobile}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        autoComplete="username"
        disabled={busy}
        onChange={(e) => setEmail(e.target.value)}
        placeholder="Email"
        aria-label="Email"
        style={inputStyle}
      />
      <input
        type="password"
        value={password}
        autoComplete="current-password"
        disabled={busy}
        onChange={(e) => setPassword(e.target.value)}
        placeholder="Password"
        aria-label="Password"
        style={{ ...inputStyle, marginTop: 10 }}
      />
      {error && (
        <div role="alert" style={errorStyle}>
          {error}
        </div>
      )}
      <button type="submit" disabled={busy} style={primaryButtonStyle(busy)}>
        {busy ? "Signing in…" : "Sign in"}
      </button>
      {props.onUseCode && (
        <button type="button" style={switchLinkStyle} onClick={props.onUseCode}>
          Use a pairing code instead
        </button>
      )}
    </form>
  );
}

/** The pairing-code (paste-a-link) form — the offline / no-account path. */
function CodeForm(props: {
  baseUrl: string;
  notice: string | null;
  onPaired(result: PairResult): void;
  onUseAccount: (() => void) | null;
}): React.ReactElement {
  const mobile = useMobileLayout();
  const [value, setValue] = React.useState("");
  const [busy, setBusy] = React.useState(false);
  const [error, setError] = React.useState<string | null>(props.notice);

  async function submit(e: React.FormEvent): Promise<void> {
    e.preventDefault();
    const token = extractToken(value);
    if (!token) {
      setError("Paste your pairing link or code first.");
      return;
    }
    setBusy(true);
    setError(null);
    try {
      const result = await pairDevice(props.baseUrl, token);
      props.onPaired(result);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Pairing failed.");
      setBusy(false);
    }
  }

  return (
    <form style={cardStyle} onSubmit={submit}>
      <div
        style={{ fontSize: 17, fontWeight: 600, letterSpacing: "-0.01em", marginBottom: 6 }}
      >
        Connect to Codemux
      </div>
      <div
        style={{
          fontSize: "var(--connect-text, 13px)",
          lineHeight: 1.5,
          color: bootstrapColors.mutedForeground,
          marginBottom: 18,
        }}
      >
        Paste the pairing link or code generated on the desktop app to pair this
        device.
      </div>
      <input
        type="text"
        value={value}
        autoFocus={!mobile}
        autoCapitalize="none"
        autoCorrect="off"
        spellCheck={false}
        disabled={busy}
        onChange={(e) => setValue(e.target.value)}
        autoComplete="off"
        enterKeyHint="go"
        placeholder="Pairing link or code"
        aria-label="Pairing link or code"
        style={{
          ...inputStyle,
          fontFamily: "var(--font-mono, ui-monospace, monospace)",
        }}
      />
      {error && (
        <div role="alert" style={errorStyle}>
          {error}
        </div>
      )}
      <button type="submit" disabled={busy} style={primaryButtonStyle(busy)}>
        {busy ? "Connecting…" : "Connect"}
      </button>
      {props.onUseAccount && (
        <button
          type="button"
          style={switchLinkStyle}
          onClick={props.onUseAccount}
        >
          Sign in with your Codemux account instead
        </button>
      )}
    </form>
  );
}

/** Chooses between account sign-in and pairing-code entry. Opens on account
 *  sign-in when the server advertises account mode, and always keeps the code
 *  path reachable (the offline / no-account fallback). `notice` says why the
 *  screen is back after a connection attempt ended (declined, timed out). */
export function ConnectScreen(props: {
  baseUrl: string;
  host: string;
  methods: AuthMethods;
  notice?: string | null;
  onPaired(result: PairResult): void;
}): React.ReactElement {
  const [mode, setMode] = React.useState<"account" | "code">(() =>
    initialAuthMode(props.methods),
  );

  return (
    <div style={overlayStyle}>
      <div style={{ width: "100%", maxWidth: 380 }}>
        {mode === "account" ? (
          <AccountForm
            baseUrl={props.baseUrl}
            notice={props.notice ?? null}
            onPaired={props.onPaired}
            onUseCode={() => setMode("code")}
          />
        ) : (
          <CodeForm
            baseUrl={props.baseUrl}
            notice={props.notice ?? null}
            onPaired={props.onPaired}
            onUseAccount={
              props.methods.account ? () => setMode("account") : null
            }
          />
        )}
        <div
          style={{
            marginTop: 16,
            fontSize: 11.5,
            color: bootstrapColors.mutedForeground,
            textAlign: "center",
          }}
        >
          {props.host}
        </div>
      </div>
    </div>
  );
}

/** How long a browser waits for the desktop to approve it before giving up.
 *  Matches the hosted relay's approval deadline. */
export const APPROVAL_TIMEOUT_MS = 5 * 60_000;

/** How long a reconnect with a stored session may take before the page offers
 *  a way out. A stored session can still be waiting for approval (the tab was
 *  reloaded or discarded mid-wait), and the transport keeps polling quietly. */
export const CONNECT_GRACE_MS = 3_000;

export function ConnectingView(props: {
  host: string;
  waiting: boolean;
  onCancel(): void;
}): React.ReactElement {
  return (
    <div style={overlayStyle}>
      <style>
        {"@keyframes codemux-remote-spin{to{transform:rotate(360deg)}}"}
      </style>
      <div style={{ textAlign: "center", maxWidth: 340 }}>
        <div
          style={{
            width: 26,
            height: 26,
            margin: "0 auto 18px",
            borderRadius: "50%",
            border: `2.5px solid ${bootstrapColors.hairline}`,
            borderTopColor: "var(--accent-ember, oklch(0.705 0.152 47))",
            animation: "codemux-remote-spin 0.8s linear infinite",
          }}
        />
        <div style={{ fontSize: 14.5, fontWeight: 600, marginBottom: 6 }}>
          {props.waiting ? "Waiting for approval" : "Connecting"}
        </div>
        <div
          style={{
            fontSize: 12.5,
            lineHeight: 1.5,
            color: bootstrapColors.mutedForeground,
          }}
        >
          {props.waiting
            ? `Approve this browser on the desktop app to finish connecting to ${props.host}. This page stops waiting after ${APPROVAL_TIMEOUT_MS / 60_000} minutes.`
            : `Reaching ${props.host}…`}
        </div>
        <button type="button" style={switchLinkStyle} onClick={props.onCancel}>
          Cancel and use a different code
        </button>
      </div>
    </div>
  );
}

type ConnectOutcome = "connected" | "unauthorized" | "cancelled" | "timed-out";

/** What the pairing screen says when a connection attempt ends without
 *  connecting. Cancelling needs no explanation. */
export function pairingNotice(
  outcome: Exclude<ConnectOutcome, "connected">,
  wasWaiting: boolean,
): string | null {
  if (outcome === "cancelled") return null;
  if (outcome === "timed-out") {
    return "Nobody approved this browser in time. Pair again, and approve the request on the desktop when it appears.";
  }
  return wasWaiting
    ? "The desktop declined this browser. Connect again and ask for it to be approved on the desktop."
    : "This browser is no longer paired. Pair again to continue.";
}

// ── Orchestration ───────────────────────────────────────────────────

export async function bootstrapRemote(): Promise<void> {
  // Hosted relay origin (app.codemux.org / `?hosted` / build flag): there is no
  // same-origin desktop to pair with. Sign into the account, pick a registered
  // desktop, and connect the app to it over iroh. The rest of the client runs
  // over that iroh pipe unchanged.
  if (isHostedOrigin()) {
    await bootstrapHosted();
    return;
  }

  const baseUrl = window.location.origin;
  const host = window.location.host;
  const overlay = new BootstrapOverlay();
  const connection = useRemoteConnectionStore.getState();
  // Probe the server: its version + whether account mode is on, which decides
  // whether to offer "Sign in with your Codemux account" alongside the code box.
  const serverInfo = await fetchServerInfo(baseUrl);
  const appVersion = serverInfo.version;
  const authMethods = resolveAuthMethods(serverInfo);

  // Pre-mount: the connect loop drives re-pairing. Post-mount ("live"): a
  // revocation flips the indicator to offline and falls back to pairing.
  let phase: "connecting" | "live" = "connecting";

  function handleStatus(status: ConnectionStatus): void {
    // Connected → a quiet chip in the title bar's right cluster; a drop
    // degrades to the loud, centered "Reconnecting…" banner in its place.
    if (status === "reconnecting") connection.setReconnecting(host);
    else if (status === "connected") connection.setConnected(host);
  }
  function handleUnauthorized(): void {
    clearSession();
    if (phase === "live") {
      connection.setOffline("Remote access revoked");
      window.setTimeout(() => window.location.reload(), 1600);
    }
    // While still connecting, the loop below re-prompts for pairing.
  }

  // 1. Deep-link pairing.
  let waiting = false;
  const fragToken = readPairToken();
  if (fragToken) {
    clearPairFragment();
    try {
      const res = await pairDevice(baseUrl, fragToken);
      waiting = !res.approved;
    } catch {
      // Fall through to the manual pairing screen.
    }
  }

  // 2. Connect, prompting for pairing whenever no valid session exists.
  let notice: string | null = null;
  for (;;) {
    let cameFromPairing = false;
    if (!loadSession()) {
      const shownNotice = notice;
      const result = await new Promise<PairResult>((resolve) => {
        overlay.render(
          <ConnectScreen
            baseUrl={baseUrl}
            host={host}
            methods={authMethods}
            notice={shownNotice}
            onPaired={resolve}
          />,
        );
      });
      notice = null;
      waiting = !result.approved;
      cameFromPairing = true;
    }

    const { transport } = installShim({
      baseUrl,
      appVersion,
      getToken: () => loadSession()?.sessionToken ?? null,
      onStatusChange: handleStatus,
      onUnauthorized: handleUnauthorized,
      // Prefetch the bulk state snapshot in parallel with the WS handshake so
      // the app's first `get_app_state` resolves without a socket round-trip
      // (and re-sync on every reconnect). Failures fall back to the WS path.
      fetchSnapshot: () =>
        fetchSnapshot(baseUrl, () => loadSession()?.sessionToken ?? null),
    });

    let approvalTimer: number | undefined;
    let graceTimer: number | undefined;
    const outcome = await new Promise<ConnectOutcome>((resolve) => {
      const showConnecting = () =>
        overlay.render(
          <ConnectingView
            host={host}
            waiting={waiting}
            onCancel={() => resolve("cancelled")}
          />,
        );
      if (waiting || cameFromPairing) showConnecting();
      // A stored session usually reconnects at once behind the splash; only
      // offer Cancel when it doesn't.
      else graceTimer = window.setTimeout(showConnecting, CONNECT_GRACE_MS);
      if (waiting) {
        approvalTimer = window.setTimeout(() => {
          // Withdraw the request so the desktop stops asking. One approved
          // just before the deadline is kept: the next ticket poll connects.
          const token = loadSession()?.sessionToken;
          void (token ? withdrawPairing(baseUrl, token) : Promise.resolve(false)).then(
            (approved) => {
              if (!approved) resolve("timed-out");
            },
          );
        }, APPROVAL_TIMEOUT_MS);
      }
      transport.connect().then(
        () => resolve("connected"),
        () => resolve("unauthorized"),
      );
    });
    window.clearTimeout(approvalTimer);
    window.clearTimeout(graceTimer);
    if (outcome === "connected") break;

    // Declined, revoked, timed out or cancelled: drop the session and
    // re-prompt from the top, saying why. A cancelled request is withdrawn
    // too (a timed-out one already was); an approved session is left alone.
    notice = pairingNotice(outcome, waiting);
    const cancelledToken =
      outcome === "cancelled" ? loadSession()?.sessionToken : undefined;
    clearSession();
    waiting = false;
    transport.close();
    if (cancelledToken) void withdrawPairing(baseUrl, cancelledToken);
  }

  overlay.remove();
  phase = "live";
}
