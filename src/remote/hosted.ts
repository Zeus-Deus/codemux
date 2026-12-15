import type { RegisteredDevice } from "./device-registry";

export type HostedPhase =
  | "signin"
  | "loading"
  | "devices"
  | "connecting"
  | "connected";

export type HostedConnectStatus =
  | "connecting"
  | "waiting-approval"
  | "offline-retrying";

export interface HostedState {
  phase: HostedPhase;
  devices: RegisteredDevice[];
  selected: RegisteredDevice | null;
  error: string | null;
  connectStatus: HostedConnectStatus;
  browserLabel: string | null;
  busy: boolean;
}

export interface HostedConnectHandlers {
  onPending(browserLabel?: string): void;
  onOfflineRetry(): void;
  onConnecting(): void;
}

export type HostedConnectFailure =
  | { reason: "unauthorized"; message: string }
  /** Grant/handshake rejected or wasm missing → return to the device list. */
  | { reason: "rejected"; message: string };

export interface HostedFlowDeps {
  /**
   * Authenticate the account (derive AuthSecret + sign in) and return the
   * account's registered devices. Throws with a user-facing message on failure.
   */
  signIn(email: string, password: string): Promise<RegisteredDevice[]>;
  /**
   * Connect the app to `device` over iroh. Resolves once the connection is live
   * (the app can mount). Uses `handlers` to surface pending/offline states.
   * Rejects with a {@link HostedConnectFailure} when the attempt is
   * unrecoverable.
   */
  connect(
    device: RegisteredDevice,
    handlers: HostedConnectHandlers,
    signal: AbortSignal,
  ): Promise<void>;
  /**
   * Kick off the GitHub OAuth redirect. Side-effecting (navigates the browser
   * away); the flow just marks itself busy first. Optional so existing callers
   * that only use email/password need not provide it.
   */
  beginGithubSignIn?(): void;
  /**
   * Finish a GitHub OAuth return: exchange the single-use `code` for the account
   * bearer, adopt it, and return the account's devices. Throws with a
   * user-facing message on failure. Optional (see {@link beginGithubSignIn}).
   */
  completeGithubSignIn?(code: string): Promise<RegisteredDevice[]>;
}

type Listener = (state: HostedState) => void;

const INITIAL: HostedState = {
  phase: "signin",
  devices: [],
  selected: null,
  error: null,
  connectStatus: "connecting",
  browserLabel: null,
  busy: false,
};

export class HostedFlow {
  private state: HostedState = { ...INITIAL };
  private readonly listeners = new Set<Listener>();
  private connectAttempt: AbortController | null = null;

  constructor(private readonly deps: HostedFlowDeps) {}

  getState(): HostedState {
    return this.state;
  }

  subscribe(fn: Listener): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }

  async submitSignIn(email: string, password: string): Promise<void> {
    if (this.state.busy) return;
    this.set({ busy: true, error: null });
    let devices: RegisteredDevice[];
    try {
      devices = await this.deps.signIn(email, password);
    } catch (err) {
      this.set({
        busy: false,
        error: err instanceof Error ? err.message : "Sign-in failed.",
      });
      return;
    }
    this.set({ busy: false, phase: "devices", devices, error: null });
  }

  startGithubSignIn(): void {
    if (this.state.busy) return;
    if (!this.deps.beginGithubSignIn) return;
    this.set({ busy: true, error: null });
    this.deps.beginGithubSignIn();
  }

  /**
   * Resume after a GitHub OAuth return: exchange the code, then move to the
   * device list on success or back to sign-in (with the reason) on failure.
   * Mirrors {@link submitSignIn} so both auth paths converge on the same state.
   */
  async resumeGithubSignIn(code: string): Promise<void> {
    if (this.state.busy) return;
    if (!this.deps.completeGithubSignIn) return;
    this.set({ busy: true, error: null, phase: "signin" });
    let devices: RegisteredDevice[];
    try {
      devices = await this.deps.completeGithubSignIn(code);
    } catch (err) {
      this.set({
        busy: false,
        phase: "signin",
        error: err instanceof Error ? err.message : "GitHub sign-in failed.",
      });
      return;
    }
    this.set({ busy: false, phase: "devices", devices, error: null });
  }

  /** Surface an error on the sign-in screen (e.g. a failed OAuth return). */
  failSignIn(message: string): void {
    this.set({ phase: "signin", busy: false, error: message });
  }

  async select(device: RegisteredDevice): Promise<void> {
    this.connectAttempt?.abort();
    const attempt = new AbortController();
    this.connectAttempt = attempt;
    this.set({
      phase: "connecting",
      selected: device,
      connectStatus: "connecting",
      browserLabel: null,
      error: null,
    });
    const handlers: HostedConnectHandlers = {
      onPending: (browserLabel) => {
        if (!attempt.signal.aborted) {
          this.set({ connectStatus: "waiting-approval", browserLabel: browserLabel ?? null });
        }
      },
      onOfflineRetry: () => {
        if (!attempt.signal.aborted) this.set({ connectStatus: "offline-retrying" });
      },
      onConnecting: () => {
        if (!attempt.signal.aborted) this.set({ connectStatus: "connecting" });
      },
    };
    try {
      await this.deps.connect(device, handlers, attempt.signal);
    } catch (err) {
      if (attempt.signal.aborted) return;
      this.connectAttempt = null;
      this.onConnectFailed(err);
      return;
    }
    if (attempt.signal.aborted) return;
    this.connectAttempt = null;
    this.set({ phase: "connected", error: null });
  }

  backToDevices(): void {
    this.connectAttempt?.abort();
    this.connectAttempt = null;
    this.set({ phase: "devices", selected: null, error: null });
  }

  reset(): void {
    this.connectAttempt?.abort();
    this.connectAttempt = null;
    this.state = { ...INITIAL };
    this.emit();
  }

  private onConnectFailed(err: unknown): void {
    const failure = asFailure(err);
    if (failure.reason === "unauthorized") {
      this.state = { ...INITIAL, error: failure.message };
      this.emit();
      return;
    }
    this.set({ phase: "devices", selected: null, error: failure.message });
  }

  private set(patch: Partial<HostedState>): void {
    this.state = { ...this.state, ...patch };
    this.emit();
  }

  private emit(): void {
    for (const fn of this.listeners) fn(this.state);
  }
}

function asFailure(err: unknown): HostedConnectFailure {
  if (
    err &&
    typeof err === "object" &&
    "reason" in err &&
    (err as { reason: unknown }).reason === "unauthorized"
  ) {
    return {
      reason: "unauthorized",
      message:
        (err as { message?: string }).message ??
        "Your session expired. Sign in again.",
    };
  }
  return {
    reason: "rejected",
    message: err instanceof Error ? err.message : "Could not connect.",
  };
}

export function isHostedOrigin(
  loc: { hostname: string; search: string } = window.location,
  env: Record<string, string | boolean | undefined> = import.meta.env as never,
): boolean {
  if (env?.VITE_CODEMUX_HOSTED === "true" || env?.VITE_CODEMUX_HOSTED === true) {
    return true;
  }
  try {
    if (new URLSearchParams(loc.search).has("hosted")) return true;
  } catch {
    /* ignore malformed search */
  }
  return loc.hostname === "app.codemux.org";
}

export function apiBaseUrl(
  env: Record<string, string | undefined> = import.meta.env as never,
): string {
  const configured = env?.VITE_CODEMUX_API_BASE;
  return (configured && configured.replace(/\/+$/, "")) || "https://api.codemux.org";
}
