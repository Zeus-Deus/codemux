import { deriveAuthSecret } from "./auth-derivation";
import { deriveDeviceName, storeSession, type RemoteSession } from "./session";

export interface AccountPairResult {
  session: RemoteSession;
  approved: boolean;
}

export interface ServerInfo {
  version: string | null;
  accountModeEnabled: boolean;
}

export interface AuthMethods {
  account: boolean;
  pairingCode: true;
}

function accountPairTransportOk(baseUrl: string): boolean {
  try {
    const { protocol, hostname } = new URL(baseUrl);
    return protocol === "https:" || (
      protocol === "http:" && (
        hostname === "localhost" ||
        hostname === "[::1]" ||
        /^127(?:\.\d{1,3}){3}$/.test(hostname)
      )
    );
  } catch {
    return false;
  }
}

export async function fetchServerInfo(
  baseUrl: string,
  fetchImpl: typeof fetch = fetch,
): Promise<ServerInfo> {
  try {
    const res = await fetchImpl(`${baseUrl}/api/health`, {
      credentials: "include",
    });
    if (!res.ok) return { version: null, accountModeEnabled: false };
    const body = (await res.json()) as {
      version?: unknown;
      account_mode_enabled?: unknown;
    };
    return {
      version: typeof body.version === "string" ? body.version : null,
      accountModeEnabled: body.account_mode_enabled === true && accountPairTransportOk(baseUrl),
    };
  } catch {
    return { version: null, accountModeEnabled: false };
  }
}

export function resolveAuthMethods(info: ServerInfo | null): AuthMethods {
  return { account: info?.accountModeEnabled === true, pairingCode: true };
}

export function initialAuthMode(methods: AuthMethods): "account" | "code" {
  return methods.account ? "account" : "code";
}

export function mapAccountPairError(
  status: number,
  code: string | null,
): string {
  switch (code) {
    case "account_mode_disabled":
      return "Account sign-in isn't enabled on this desktop. Turn on Account access in Remote access settings, or pair with a code.";
    case "account_secure_transport_required":
      return "Account sign-in requires HTTPS or an explicit HTTP opt-in on the desktop. Use a pairing code or connect through From anywhere.";
    case "account_signed_out":
      return "Sign in to your Codemux account on the desktop first, then try again.";
    case "account_mismatch":
      return "That account isn't the one signed in on this desktop. Sign in with the desktop's account.";
    case "account_session_changed":
      return "The desktop’s sign-in changed. Try signing in again.";
    case "account_auth_failed":
      return "That email or password is incorrect.";
    case "origin_mismatch":
      return "This device isn't allowed to sign in from here.";
    case "rate_limited":
      return "Too many attempts. Wait a minute and try again.";
    case "invalid_request":
      return "Enter your email and password.";
    default:
      break;
  }
  if (status === 429) return "Too many attempts. Wait a minute and try again.";
  if (status === 401) return "That email or password is incorrect.";
  if (status === 403) return "This device can't sign in to that account here.";
  return `Sign-in failed (${status}).`;
}

/**
 * Sign into the desktop's Codemux account and mint a web-remote session.
 * Derives the AuthSecret locally (raw password never leaves the browser),
 * POSTs `{email, auth_secret}`, stores the returned session, and reports
 * whether it still needs desktop approval.
 */
export async function pairAccount(
  baseUrl: string,
  email: string,
  password: string,
  fetchImpl: typeof fetch = fetch,
): Promise<AccountPairResult> {
  if (!accountPairTransportOk(baseUrl)) {
    throw new Error(mapAccountPairError(403, "account_secure_transport_required"));
  }
  const authSecret = await deriveAuthSecret(password, email);
  const res = await fetchImpl(`${baseUrl}/api/pair-account`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    credentials: "include",
    redirect: "error",
    body: JSON.stringify({
      email: email.trim(),
      auth_secret: authSecret,
      device_name: deriveDeviceName(),
    }),
  });
  if (!res.ok) {
    let code: string | null = null;
    try {
      const body = (await res.json()) as { error?: unknown };
      if (typeof body.error === "string") code = body.error;
    } catch {
      /* non-JSON error body — fall back to the status-derived message */
    }
    throw new Error(mapAccountPairError(res.status, code));
  }
  const body = (await res.json()) as {
    session_id?: unknown;
    session_token?: unknown;
    approved?: unknown;
  };
  if (
    typeof body.session_id !== "string" ||
    typeof body.session_token !== "string"
  ) {
    throw new Error("The sign-in response was incomplete.");
  }
  const session: RemoteSession = {
    sessionId: body.session_id,
    sessionToken: body.session_token,
  };
  storeSession(session);
  return { session, approved: body.approved !== false };
}
