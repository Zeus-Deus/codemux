/**
 * Hosted-relay bootstrap UI + orchestration.
 *
 * Rendered when the client is served from the hosted origin (see
 * `isHostedOrigin`). It walks the {@link HostedFlow} state machine —
 * **sign in → pick a device → connect over iroh** — and, once a device is
 * selected, wires the account device-registry into {@link installShim} via the
 * iroh {@link createIrohConnection} seams so the entire existing web client then
 * runs over the iroh pipe unchanged.
 *
 * The screens reuse the standalone pairing aesthetic (shared styles exported
 * from `bootstrap-ui.tsx`) and the Stage-A password derivation
 * (`deriveAuthSecret`), so the hosted flow looks and feels like the LAN pairing
 * flow it replaces.
 */
import React from "react";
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
import { deriveAuthSecret } from "./auth-derivation";
import {
  DeviceRegistry,
  type DeviceRegistryError,
  type RegisteredDevice,
} from "./device-registry";
import {
  apiBaseUrl,
  HostedFlow,
  type HostedConnectHandlers,
  type HostedFlowDeps,
  type HostedState,
} from "./hosted";
import {
  clearOAuthParams,
  exchangeAuthCode,
  prepareGithubOAuth,
  readOAuthReturn,
  sessionOAuthStore,
} from "./hosted-oauth";
import { createIrohConnection } from "./iroh-connection";
import { IrohWasmUnavailableError, loadIrohDialer } from "./iroh-wasm-loader";
import { installShim } from "./shim";
import type { ConnectionStatus, RemoteTransport } from "./transport";
import { useRemoteConnectionStore } from "./remote-connection-store";

const WASM_UNAVAILABLE_COPY =
  "Relay client unavailable — build it with scripts/build-iroh-wasm.sh, then redeploy.";

/**
 * Entry point for the hosted flow. Resolves once the app is connected over iroh
 * (so `main.tsx` can mount React); before that it owns a standalone overlay for
 * sign-in / device-pick / connecting.
 */
export async function bootstrapHosted(): Promise<void> {
  const base = apiBaseUrl();
  const registry = new DeviceRegistry({ baseUrl: base });
  const overlay = new BootstrapOverlay();
  const connection = useRemoteConnectionStore.getState();

  // Warm the wasm client in the background so a missing artifact surfaces fast.
  void loadIrohDialer().catch(() => {
    /* handled at connect time */
  });

  let phase: "connecting" | "live" = "connecting";

  function handleStatus(status: ConnectionStatus, deviceName: string): void {
    if (status === "reconnecting") connection.setReconnecting(deviceName);
    else if (status === "connected") connection.setConnected(deviceName);
  }

  function handleUnauthorized(): void {
    if (phase === "live") {
      connection.setOffline("Remote access revoked");
      window.setTimeout(() => window.location.reload(), 1600);
    }
  }

  const oauthStore = sessionOAuthStore();
  const notificationKey = "codemux.hosted.notification-return";

  const deps: HostedFlowDeps = {
    async signIn(email, password) {
      // Derive the AuthSecret locally — the raw password never leaves the page.
      const authSecret = await deriveAuthSecret(password, email);
      await registry.signIn(email, authSecret);
      return registry.listDevices();
    },
    connect(device, handlers, signal) {
      return connectOverIroh({
        registry,
        device,
        handlers,
        signal,
        onStatus: (s) => handleStatus(s, device.name),
        onUnauthorized: handleUnauthorized,
      });
    },
    beginGithubSignIn() {
      // Mint + store the state, then hand the browser to the API's OAuth
      // interstitial. This unloads the page; the return leg is handled below.
      const target = new URLSearchParams();
      const params = new URLSearchParams(location.search);
      for (const key of ["device", "workspace", "pane"]) {
        const value = params.get(key); if (value && value.length <= 256) target.set(key, value);
      }
      oauthStore.set(notificationKey, target.toString());
      const { url } = prepareGithubOAuth({
        apiBase: base,
        returnTo: window.location.origin,
        store: oauthStore,
      });
      window.location.assign(url);
    },
    async completeGithubSignIn(code) {
      const session = await exchangeAuthCode({ apiBase: base, code });
      // Adopt the bearer exactly as the email/password path does, then list.
      registry.setToken(session.token);
      return registry.listDevices();
    },
  };

  const flow = new HostedFlow(deps);
  let selectedNotificationDevice = false;

  // Handle a GitHub OAuth return before the first paint: verify the echoed
  // state, then trade the single-use code for a bearer. The code is stripped
  // from the URL immediately so a refresh/screenshot can't leak it.
  const ret = readOAuthReturn(window.location.search, oauthStore);
  if (ret.kind !== "none") {
    clearOAuthParams(window.location, window.history);
  }

  const savedTarget = oauthStore.get(notificationKey);
  if (ret.kind !== "none") oauthStore.remove(notificationKey);
  if (ret.kind === "code" && savedTarget) {
    const target = new URLSearchParams(savedTarget);
    const url = new URL(location.href);
    for (const key of ["device", "workspace", "pane"]) {
      const value = target.get(key); if (value && value.length <= 256) url.searchParams.set(key, value);
    }
    history.replaceState(history.state, "", url);
  }
  const notificationDevice = new URLSearchParams(location.search).get("device");

  const done = new Promise<void>((resolve) => {
    flow.subscribe((state) => {
      overlay.render(<HostedScreen state={state} flow={flow} apiHost={hostOf(base)} />);
      if (state.phase === "connected") resolve();
      if (state.phase === "devices" && notificationDevice && !selectedNotificationDevice) {
        selectedNotificationDevice = true;
        const device = state.devices.find(d => d.id === notificationDevice);
        if (device) void flow.select(device);
      }
    });
  });

  if (ret.kind === "code") {
    void flow.resumeGithubSignIn(ret.code);
  } else if (ret.kind === "error") {
    flow.failSignIn(ret.message);
  }

  // Initial paint (covers the "none" case; resume/fail above already emitted).
  overlay.render(
    <HostedScreen state={flow.getState()} flow={flow} apiHost={hostOf(base)} />,
  );

  await done;
  overlay.remove();
  phase = "live";
}

interface ConnectArgs {
  registry: DeviceRegistry;
  device: RegisteredDevice;
  handlers: HostedConnectHandlers;
  onStatus(status: ConnectionStatus): void;
  onUnauthorized(): void;
  signal: AbortSignal;
}

/**
 * Install the shim over an iroh connection to `device` and resolve once the
 * first live connection is up. Rejects with a `{reason}` the {@link HostedFlow}
 * classifies (unauthorized → back to sign-in; anything else → back to the
 * picker).
 */
export async function connectOverIroh(args: ConnectArgs): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let transport: RemoteTransport | null = null;
    let settled = false;
    let stopped = false;
    let waitingApproval = false;
    let lastError: string | null = null;
    // Bound the whole startup, including WASM loading, grant minting and dial.
    // Live reconnects retain the transport's normal indefinite retry policy.
    function timeout(): void {
      finish(new Error(waitingApproval
        ? `Approval on ${args.device.name} timed out. Approve this browser in Remote access, then try again.`
        : `Connection to ${args.device.name} timed out. Check that Codemux is running ` +
          "with Remote access enabled on that desktop, then try again." +
          (lastError ? ` (${lastError})` : "")));
    }
    let timer = window.setTimeout(timeout, 30_000);
    let approvalTimer: number | null = null;

    function offlineRetry(): void {
      if (settled) return;
      if (waitingApproval) {
        waitingApproval = false;
        window.clearTimeout(timer);
        timer = window.setTimeout(timeout, 30_000);
      }
      args.handlers.onOfflineRetry();
    }

    function finish(error?: unknown): void {
      if (settled) return;
      settled = true;
      window.clearTimeout(timer);
      if (approvalTimer !== null) window.clearTimeout(approvalTimer);
      args.signal.removeEventListener("abort", cancel);
      if (error !== undefined) {
        stopped = true;
        transport?.close();
        reject(error);
      } else {
        resolve();
      }
    }

    function cancel(): void {
      finish(new DOMException("Connection cancelled", "AbortError"));
    }
    args.signal.addEventListener("abort", cancel, { once: true });
    if (args.signal.aborted) {
      cancel();
      return;
    }

    void (async () => {
      try {
        const dialer = await loadIrohDialer();
        // A late WASM load must not install a shim for an expired attempt.
        if (settled) return;
        const conn = createIrohConnection({
          registry: args.registry,
          deviceId: args.device.id,
          dialer,
          onPending: (browserLabel) => {
            if (settled) return;
            if (!waitingApproval) {
              waitingApproval = true;
              window.clearTimeout(timer);
              // Keep the first approval deadline across offline/pending transitions.
              if (approvalTimer === null) {
                approvalTimer = window.setTimeout(timeout, 5 * 60_000);
              }
            }
            args.handlers.onPending(browserLabel);
          },
          onBrowserRejected: (reason) => {
            finish(new Error(reason === "session_revoked"
              ? `Remote access on ${args.device.name} revoked this browser.`
              : "Refresh this tab to update Codemux, then try again."));
          },
          onMintError: (err: DeviceRegistryError) => {
            if (!settled && (
              err.kind === "offline" ||
              err.kind === "network" ||
              err.kind === "server" ||
              err.kind === "rate_limited"
            )) {
              lastError = err.message;
              offlineRetry();
            }
          },
          onTransportError: (err) => {
            if (settled) return;
            lastError = err instanceof Error ? err.message : typeof err === "string" ? err : null;
            offlineRetry();
          },
        });
        ({ transport } = installShim({
          baseUrl: window.location.origin,
          viewHost: args.device.id,
          appVersion: null,
          getToken: () => null,
          onStatusChange: (status) => { if (!stopped) args.onStatus(status); },
          onUnauthorized: () => {
            if (stopped) return;
            args.onUnauthorized();
            finish({
              reason: "unauthorized",
              message: "Your account session expired. Sign in again.",
            });
          },
          deps: { fetchImpl: conn.fetchImpl, wsFactory: conn.wsFactory },
        }));
        await transport.connect();
        finish();
      } catch (err) {
        finish(err instanceof IrohWasmUnavailableError ? new Error(WASM_UNAVAILABLE_COPY) : err);
      }
    })();
  });
}

function hostOf(url: string): string {
  try {
    return new URL(url).host;
  } catch {
    return url;
  }
}

// ── Screens ─────────────────────────────────────────────────────────

/** Exported for the screen tests; `bootstrapHosted` is the only caller. */
export function HostedScreen(props: {
  state: HostedState;
  flow: HostedFlow;
  apiHost: string;
}): React.ReactElement {
  const { state, flow, apiHost } = props;
  let body: React.ReactElement;
  switch (state.phase) {
    case "signin":
      body = <SignInForm state={state} flow={flow} />;
      break;
    case "loading":
      body = <Spinner title="Loading devices" detail={`Reaching ${apiHost}…`} />;
      break;
    case "devices":
      body =
        state.devices.length === 0 ? (
          <NoDevices flow={flow} error={state.error} />
        ) : (
          <DevicePicker state={state} flow={flow} />
        );
      break;
    case "connecting":
      body = <ConnectingScreen state={state} flow={flow} />;
      break;
    case "connected":
    default:
      body = <Spinner title="Connected" detail="Loading…" />;
      break;
  }
  const signedOut = state.phase === "signin";
  return (
    <div style={overlayStyle}>
      <div style={columnStyle}>
        <HostedHeader tagline={signedOut} />
        {body}
        {signedOut && <SignedOutFooter />}
      </div>
    </div>
  );
}

/**
 * Page-level identity for the hosted client.
 *
 * Someone who follows a link to the hosted origin without an account lands on
 * this screen first, so it has to say what it is before it asks for
 * credentials. The mark and wordmark show on every bootstrap phase; the line
 * of context only while signed out, where it is the only thing explaining the
 * page.
 */
function HostedHeader(props: { tagline: boolean }): React.ReactElement {
  return (
    <header style={headerStyle}>
      <div style={wordmarkRowStyle}>
        <CodemuxMark />
        <span style={wordmarkStyle}>Codemux</span>
      </div>
      {props.tagline && (
        <p style={taglineStyle}>
          The web client for a desktop you’ve connected.
        </p>
      )}
    </header>
  );
}

/**
 * The way out for a visitor with no account and no connected machine: a link
 * back to the marketing site, and the one command that makes a desktop show up
 * in the picker behind this form.
 */
function SignedOutFooter(): React.ReactElement {
  return (
    <div style={footerStyle}>
      <p style={footerLineStyle}>
        Don’t have a machine set up yet?{" "}
        <a href="https://codemux.org" style={footerLinkStyle}>
          codemux.org →
        </a>
      </p>
      <p style={footerLineStyle}>
        Already running Codemux? Run <code style={inlineCodeStyle}>codemux connect</code>{" "}
        on that desktop to make it reachable here.
      </p>
    </div>
  );
}

/**
 * Codemux bracket-fork logomark, inline so the pre-app screen still ships no
 * external assets (`src/assets/codemux-logomark.svg` is a fixed near-white and
 * would vanish on a stored light palette). Strokes take `currentColor`; the two
 * fork nodes take the ember accent, the one brand colour the card already uses.
 */
function CodemuxMark(): React.ReactElement {
  const ember = "var(--accent-ember, oklch(0.705 0.152 47))";
  return (
    <svg
      width="22"
      height="22"
      viewBox="0 0 40 40"
      fill="none"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path
        d="M6 10 L14 20 L6 30"
        stroke="currentColor"
        strokeWidth="2.8"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
      <path
        d="M18 20 H24 M24 20 L32 12 M24 20 L32 28"
        stroke="currentColor"
        strokeWidth="2.5"
        strokeLinecap="round"
      />
      <circle cx="32" cy="12" r="2.5" fill={ember} />
      <circle cx="32" cy="28" r="2.5" fill={ember} />
    </svg>
  );
}

function SignInForm(props: {
  state: HostedState;
  flow: HostedFlow;
}): React.ReactElement {
  const [email, setEmail] = React.useState("");
  const [password, setPassword] = React.useState("");
  const busy = props.state.busy;

  function submit(e: React.FormEvent): void {
    e.preventDefault();
    if (!email.trim() || !password) return;
    void props.flow.submitSignIn(email, password);
  }

  const canGithub = typeof props.flow.startGithubSignIn === "function";

  return (
    <div style={cardStyle}>
      <div style={titleStyle}>Sign in</div>
      <div style={subtitleStyle}>
        Use the same Codemux account you signed in with on the desktop.
      </div>
      {canGithub && (
        <>
          <button
            type="button"
            disabled={busy}
            onClick={() => props.flow.startGithubSignIn()}
            style={githubButtonStyle(busy)}
            aria-label="Sign in with GitHub"
          >
            <GithubMark />
            <span>Sign in with GitHub</span>
          </button>
          <div style={dividerStyle} aria-hidden="true">
            <span style={dividerLineStyle} />
            <span style={dividerTextStyle}>or</span>
            <span style={dividerLineStyle} />
          </div>
        </>
      )}
      <form onSubmit={submit}>
        <input
          type="email"
          autoCapitalize="none"
          autoCorrect="off"
          spellCheck={false}
          value={email}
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
        {props.state.error && (
          <div role="alert" style={errorStyle}>
            {props.state.error}
          </div>
        )}
        <button type="submit" disabled={busy} style={primaryButtonStyle(busy)}>
          {busy ? "Signing in…" : "Sign in with email"}
        </button>
      </form>
      <div style={derivationNoteStyle}>
        With email, your password is stretched on this device and never sent
        as-is.
      </div>
    </div>
  );
}

/** GitHub logo mark (inline SVG — the bundle ships no external assets). */
function GithubMark(): React.ReactElement {
  return (
    <svg
      width="16"
      height="16"
      viewBox="0 0 16 16"
      fill="currentColor"
      aria-hidden="true"
      style={{ flexShrink: 0 }}
    >
      <path d="M8 0C3.58 0 0 3.58 0 8c0 3.54 2.29 6.53 5.47 7.59.4.07.55-.17.55-.38 0-.19-.01-.82-.01-1.49-2.01.37-2.53-.49-2.69-.94-.09-.23-.48-.94-.82-1.13-.28-.15-.68-.52-.01-.53.63-.01 1.08.58 1.23.82.72 1.21 1.87.87 2.33.66.07-.52.28-.87.51-1.07-1.78-.2-3.64-.89-3.64-3.95 0-.87.31-1.59.82-2.15-.08-.2-.36-1.02.08-2.12 0 0 .67-.21 2.2.82.64-.18 1.32-.27 2-.27.68 0 1.36.09 2 .27 1.53-1.04 2.2-.82 2.2-.82.44 1.1.16 1.92.08 2.12.51.56.82 1.27.82 2.15 0 3.07-1.87 3.75-3.65 3.95.29.25.54.73.54 1.48 0 1.07-.01 1.93-.01 2.2 0 .21.15.46.55.38A8.01 8.01 0 0 0 16 8c0-4.42-3.58-8-8-8Z" />
    </svg>
  );
}

function DevicePicker(props: {
  state: HostedState;
  flow: HostedFlow;
}): React.ReactElement {
  return (
    <div style={cardStyle}>
      <div style={titleStyle}>Choose a device</div>
      <div style={subtitleStyle}>
        Pick the desktop you want to connect to. Only desktops you have enabled
        for remote access appear here.
      </div>
      {props.state.error && (
        <div role="alert" style={{ ...errorStyle, marginBottom: 10 }}>
          {props.state.error}
        </div>
      )}
      <div style={{ display: "flex", flexDirection: "column", gap: 8 }}>
        {props.state.devices.map((device) => (
          <button
            key={device.id}
            type="button"
            onClick={() => void props.flow.select(device)}
            style={deviceRowStyle}
          >
            <span style={{ fontWeight: 600, fontSize: "var(--connect-text, 13.5px)" }}>{device.name}</span>
            <span
              style={{
                fontSize: "var(--connect-small, 11.5px)",
                color: bootstrapColors.mutedForeground,
              }}
            >
              {device.platform}
              {device.lastSeenAt ? ` · ${relativeSeen(device.lastSeenAt)}` : ""}
            </span>
          </button>
        ))}
      </div>
      <button
        type="button"
        style={switchLinkStyle}
        onClick={() => props.flow.reset()}
      >
        Sign in with a different account
      </button>
    </div>
  );
}

function NoDevices(props: {
  flow: HostedFlow;
  error: string | null;
}): React.ReactElement {
  return (
    <div style={cardStyle}>
      <div style={titleStyle}>No devices yet</div>
      <div style={subtitleStyle}>
        None of your desktops are set up for remote access. On a desktop running
        Codemux, open <strong>Settings → Connections → Remote access</strong> and turn on
        relay mode, then refresh this page.
      </div>
      {props.error && (
        <div role="alert" style={errorStyle}>
          {props.error}
        </div>
      )}
      <button
        type="button"
        style={switchLinkStyle}
        onClick={() => props.flow.reset()}
      >
        Sign in with a different account
      </button>
    </div>
  );
}

function ConnectingScreen(props: { state: HostedState; flow: HostedFlow }): React.ReactElement {
  const name = props.state.selected?.name ?? "your device";
  let title: string;
  let detail: string;
  switch (props.state.connectStatus) {
    case "waiting-approval":
      title = "Waiting for approval";
      detail = props.state.browserLabel
        ? `Approve “${props.state.browserLabel}” on ${name} to finish connecting.`
        : `Approve this browser on ${name} to finish connecting.`;
      break;
    case "offline-retrying":
      title = "Device offline";
      detail = `${name} isn't reachable right now — retrying…`;
      break;
    case "connecting":
    default:
      title = "Connecting";
      detail = `Establishing a secure connection to ${name}…`;
      break;
  }
  return (
    <div>
      <Spinner title={title} detail={detail} />
      <button type="button" style={switchLinkStyle} onClick={() => props.flow.backToDevices()}>
        Back to devices
      </button>
    </div>
  );
}

function Spinner(props: { title: string; detail: string }): React.ReactElement {
  return (
    <div style={{ textAlign: "center", maxWidth: 360, margin: "0 auto" }}>
      <style>{"@keyframes codemux-hosted-spin{to{transform:rotate(360deg)}}"}</style>
      <div
        style={{
          width: 26,
          height: 26,
          margin: "0 auto 18px",
          borderRadius: "50%",
          border: `2.5px solid ${bootstrapColors.hairline}`,
          borderTopColor: "var(--accent-ember, oklch(0.705 0.152 47))",
          animation: "codemux-hosted-spin 0.8s linear infinite",
        }}
      />
      <div style={titleStyle}>{props.title}</div>
      <div style={{ ...subtitleStyle, marginBottom: 0 }}>{props.detail}</div>
    </div>
  );
}

// ── Local styles ────────────────────────────────────────────────────

const columnStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  alignItems: "center",
  width: "100%",
  maxWidth: 420,
};

const headerStyle: React.CSSProperties = {
  textAlign: "center",
  marginBottom: 18,
};

const wordmarkRowStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 8,
};

/** The one step up the scale from {@link titleStyle}: this is the page, the
 *  card titles below it are sections of it. */
const wordmarkStyle: React.CSSProperties = {
  fontSize: 17,
  fontWeight: 600,
  letterSpacing: "-0.01em",
};

const taglineStyle: React.CSSProperties = {
  margin: "6px 0 0",
  fontSize: "var(--connect-text, 13px)",
  lineHeight: 1.5,
  color: bootstrapColors.mutedForeground,
};

const footerStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 6,
  width: "100%",
  maxWidth: 380,
  marginTop: 16,
  textAlign: "center",
};

const footerLineStyle: React.CSSProperties = {
  margin: 0,
  fontSize: "var(--connect-small, 12.5px)",
  lineHeight: 1.5,
  color: bootstrapColors.mutedForeground,
};

const footerLinkStyle: React.CSSProperties = {
  color: bootstrapColors.foreground,
  fontWeight: 500,
  textDecoration: "underline",
  textUnderlineOffset: 2,
};

const inlineCodeStyle: React.CSSProperties = {
  fontFamily: "var(--font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)",
  fontSize: "0.95em",
  color: bootstrapColors.foreground,
};

const titleStyle: React.CSSProperties = {
  fontSize: "var(--connect-title, 14.5px)",
  fontWeight: 600,
  letterSpacing: "-0.01em",
  marginBottom: 6,
};

const subtitleStyle: React.CSSProperties = {
  fontSize: "var(--connect-text, 13px)",
  lineHeight: 1.5,
  color: bootstrapColors.mutedForeground,
  marginBottom: 18,
};

const githubButtonStyle = (busy: boolean): React.CSSProperties => ({
  display: "flex",
  alignItems: "center",
  justifyContent: "center",
  gap: 8,
  width: "100%",
  padding: "10px 14px",
  fontSize: 13.5,
  fontWeight: 600,
  cursor: busy ? "default" : "pointer",
  color: bootstrapColors.foreground,
  background: bootstrapColors.background,
  border: `1px solid ${bootstrapColors.fieldBorder}`,
  borderRadius: 9,
  opacity: busy ? 0.7 : 1,
});

const dividerStyle: React.CSSProperties = {
  display: "flex",
  alignItems: "center",
  gap: 10,
  margin: "14px 0",
};

const dividerLineStyle: React.CSSProperties = {
  flex: 1,
  height: 1,
  background: bootstrapColors.hairline,
};

const dividerTextStyle: React.CSSProperties = {
  fontSize: 11,
  color: bootstrapColors.mutedForeground,
};

const derivationNoteStyle: React.CSSProperties = {
  marginTop: 14,
  fontSize: "var(--connect-small, 11px)",
  lineHeight: 1.45,
  color: bootstrapColors.mutedForeground,
};

const deviceRowStyle: React.CSSProperties = {
  display: "flex",
  flexDirection: "column",
  gap: 2,
  alignItems: "flex-start",
  textAlign: "left",
  padding: "11px 13px",
  cursor: "pointer",
  color: bootstrapColors.foreground,
  background: bootstrapColors.background,
  border: `1px solid ${bootstrapColors.fieldBorder}`,
  borderRadius: 9,
};

/** Coarse "last seen" label for the device list. */
function relativeSeen(iso: string): string {
  const then = Date.parse(iso);
  if (Number.isNaN(then)) return "";
  const secs = Math.max(0, (Date.now() - then) / 1000);
  if (secs < 90) return "online";
  if (secs < 3600) return `${Math.round(secs / 60)}m ago`;
  if (secs < 86400) return `${Math.round(secs / 3600)}h ago`;
  return `${Math.round(secs / 86400)}d ago`;
}
