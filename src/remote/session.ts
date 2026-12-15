/**
 * Persistent web-remote session storage.
 *
 * A paired browser stores its `{sessionId, sessionToken}` in
 * `localStorage` (per-origin, so two different desktop servers never
 * share a session). The token is the long-lived bearer credential the
 * transport exchanges for short-lived WebSocket tickets. Revocation on
 * the desktop invalidates it; the transport then clears this store and
 * the bootstrap flow falls back to the pairing screen.
 */

export interface RemoteSession {
  sessionId: string;
  sessionToken: string;
}

const SESSION_KEY = "codemux.web-remote.session";

export function loadSession(): RemoteSession | null {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<RemoteSession>;
    if (
      typeof parsed.sessionId === "string" &&
      typeof parsed.sessionToken === "string"
    ) {
      return { sessionId: parsed.sessionId, sessionToken: parsed.sessionToken };
    }
    return null;
  } catch {
    return null;
  }
}

export function storeSession(session: RemoteSession): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    /* storage unavailable (private mode / quota) — non-fatal */
  }
}

/** Drop the session (revocation / unauthorized). */
export function clearSession(): void {
  try {
    localStorage.removeItem(SESSION_KEY);
  } catch {
    // External: A browser may deny storage access even after the host has revoked the session.
  }
}

export function deriveDeviceName(): string {
  const ua = typeof navigator !== "undefined" ? navigator.userAgent || "" : "";
  const browser = /Edg\//.test(ua)
    ? "Edge"
    : /OPR\/|Opera/.test(ua)
      ? "Opera"
      : /Firefox\//.test(ua)
        ? "Firefox"
        : /Chrome\//.test(ua)
          ? "Chrome"
          : /Safari\//.test(ua)
            ? "Safari"
            : "Browser";
  const os = /Android/.test(ua)
    ? "Android"
    : /iPhone|iPad|iPod/.test(ua)
      ? "iOS"
      : /Windows/.test(ua)
        ? "Windows"
        : /Mac OS X|Macintosh/.test(ua)
          ? "macOS"
          : /Linux/.test(ua)
            ? "Linux"
            : typeof navigator !== "undefined" && navigator.platform
              ? navigator.platform
              : "Unknown";
  return `${browser} on ${os}`;
}
