/**
 * Pure helpers for the Remote Access settings section.
 *
 * Kept separate from the component so the security-hint logic, pending-
 * badge derivation, device labelling and countdown formatting can be unit
 * tested without rendering React.
 */
import type {
  WebRemoteBindScope,
  WebRemoteEndpoint,
  WebRemotePairingInfo,
  WebRemoteSessionView,
  WebRemoteStatus,
} from "@/tauri/types";

export interface BindScopeOption {
  value: WebRemoteBindScope;
  label: string;
  detail: string;
}

export const BIND_SCOPE_OPTIONS: BindScopeOption[] = [
  {
    value: "all",
    label: "All networks",
    detail:
      "Plain HTTP on every interface. Network observers can intercept pairing links, sessions, and control traffic. Use a trusted network or an HTTPS proxy with direct access to this port blocked.",
  },
  {
    value: "tailscale",
    label: "Tailscale only",
    detail:
      "Listens only on your Tailscale address (plus this device). Recommended on untrusted networks — the port isn't exposed to the local LAN.",
  },
  {
    value: "loopback",
    label: "This device only",
    detail:
      "Listens only on 127.0.0.1. Reachable just from this computer — e.g. tunnelled in over SSH.",
  },
];

export function lanEnabledOf(status: WebRemoteStatus | null): boolean {
  return status?.lan_enabled ?? true;
}

export function lanExposurePhrase(scope: WebRemoteBindScope): string {
  switch (scope) {
    case "tailscale":
      return "your Tailscale address and this device only";
    case "loopback":
      return "this device only (127.0.0.1)";
    default:
      return "every network interface of this machine";
  }
}

export function describeExposure(status: WebRemoteStatus | null): string {
  const enabled = status?.enabled ?? false;
  const lan = lanEnabledOf(status);
  const relay = status?.relay_mode_enabled ?? false;
  const where = lanExposurePhrase(bindScopeOf(status));
  const approval = !(status?.trust_account_browsers ?? false);
  const relayClause = approval
    ? "browsers signed into your Codemux account can reach it from anywhere, once you approve them"
    : "browsers signed into your Codemux account can reach it from anywhere, without approval";

  if (!enabled) {
    if (lan && relay) {
      return `Turning this on starts a server that listens on ${where}, and lets browsers signed into your Codemux account reach it from anywhere.`;
    }
    if (lan) return `Turning this on starts a server that listens on ${where}.`;
    if (relay) {
      return "Turning this on lets browsers signed into your Codemux account reach this machine from anywhere. Nothing listens on your network.";
    }
    return "Turning this on doesn't open anything by itself — you choose how devices connect next.";
  }
  const listening = lan && (status?.running ?? false);
  const relayLive =
    relay && (status?.relay_running ?? false) && !status?.registration_error;
  if (listening && relayLive) return `The server listens on ${where}, and ${relayClause}.`;
  if (listening) {
    return relay
      ? `The server listens on ${where}. From-anywhere access isn't working right now, so nothing is reachable from outside those networks.`
      : `The server listens on ${where}. Nothing is reachable from outside those networks.`;
  }
  if (relayLive) return `Nothing listens on your network — ${relayClause}.`;
  if (lan || relay) {
    const lanDown = status?.bind_error
      ? "the server couldn't start listening"
      : "the server isn't listening yet";
    if (lan && relay) {
      return `Neither way in is working right now — ${lanDown} and from-anywhere access is down — so nothing can reach this machine.`;
    }
    if (lan) {
      return `${lanDown.charAt(0).toUpperCase()}${lanDown.slice(1)}, so nothing can reach this machine right now.`;
    }
    return "From-anywhere access isn't working right now, and nothing listens on your network, so nothing can reach this machine.";
  }
  return "Nothing can reach this machine yet — turn on a way to connect below.";
}

export function bindScopeOf(status: WebRemoteStatus | null): WebRemoteBindScope {
  return status?.bind_scope ?? "loopback";
}

export function bindScopeLabel(scope: WebRemoteBindScope): string {
  return BIND_SCOPE_OPTIONS.find((o) => o.value === scope)?.label ?? scope;
}

export type OriginReach = "loopback" | "tailnet" | "lan";

export function classifyOriginHost(hostname: string): OriginReach {
  const host = (hostname || "")
    .trim()
    .replace(/^\[/, "")
    .replace(/\]$/, "")
    .toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost")) return "loopback";
  if (host === "::1") return "loopback";
  if (/^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host)) return "loopback";
  if (host.endsWith(".ts.net")) return "tailnet";
  if (host.startsWith("fd7a:115c:a1e0")) return "tailnet";
  const v4 = /^(\d{1,3})\.(\d{1,3})\.\d{1,3}\.\d{1,3}$/.exec(host);
  if (v4) {
    const a = Number(v4[1]);
    const b = Number(v4[2]);
    if (a === 100 && b >= 64 && b <= 127) return "tailnet";
  }
  return "lan";
}

export function originSurvivesScope(
  reach: OriginReach,
  scope: WebRemoteBindScope,
): boolean {
  switch (scope) {
    case "all":
      return true;
    case "tailscale":
      return reach === "loopback" || reach === "tailnet";
    case "loopback":
      return reach === "loopback";
    default:
      return true;
  }
}

export function originHostSurvivesScope(
  hostname: string,
  scope: WebRemoteBindScope,
): boolean {
  return originSurvivesScope(classifyOriginHost(hostname), scope);
}

export function isRebindDisconnectError(err: unknown): boolean {
  const msg =
    err instanceof Error
      ? err.message
      : typeof err === "string"
        ? err
        : "";
  return /connection lost|not connected/i.test(msg);
}

// ── Endpoint security ────────────────────────────────────────────────

export function endpointIsSecure(ep: WebRemoteEndpoint): boolean {
  return ep.secure || /^https:/i.test(ep.url);
}

export interface EndpointSecurityHint {
  secure: boolean;
  badge: string;
  detail: string;
}

/**
 * The per-endpoint security note surfaced next to each URL. Secure
 * origins are marked "Secure"; plain-HTTP origins carry the explicit
 * degradation warning (clipboard + notifications disabled) so the user
 * understands why the web client feels limited there. A globally routable
 * address (`kind: "public"` — e.g. a hosted box's public IPv4) additionally
 * says so out loud: unlike a LAN or mesh address, anyone on the internet who
 * finds the port can reach the pairing screen.
 */
export function endpointSecurityHint(ep: WebRemoteEndpoint): EndpointSecurityHint {
  if (endpointIsSecure(ep)) {
    return {
      secure: true,
      badge: "Secure",
      detail: "Secure origin — clipboard and notifications work in the browser.",
    };
  }
  if (ep.kind === "public") {
    return {
      secure: false,
      badge: "Public",
      detail:
        "Reachable from the internet over plain HTTP — anyone who can reach this port can load the pairing screen, and browser clipboard and notifications are disabled here. Put it behind HTTPS (a reverse proxy) or a mesh VPN, and keep the firewall tight.",
    };
  }
  return {
    secure: false,
    badge: "Limited",
    detail:
      "Insecure origin — browser clipboard and notifications are disabled here. Serve over HTTPS (your mesh VPN's serve feature or a reverse proxy) to lift the limit.",
  };
}

export type EndpointGroupId =
  | "this_device"
  | "local_network"
  | "tailscale"
  | "public_internet"
  | "other";

export interface EndpointGroupMeta {
  id: EndpointGroupId;
  title: string;
  explanation: string;
  collapsible: boolean;
}

export const ENDPOINT_GROUPS: EndpointGroupMeta[] = [
  {
    id: "this_device",
    title: "This device",
    explanation: "Only this computer",
    collapsible: false,
  },
  {
    id: "local_network",
    title: "Local network",
    explanation: "Other devices on your home/office network",
    collapsible: false,
  },
  {
    id: "tailscale",
    title: "Tailscale",
    explanation:
      "Reach this machine from anywhere on your tailnet — set up Tailscale's HTTPS serve for a secure connection",
    collapsible: false,
  },
  {
    id: "public_internet",
    title: "Public internet",
    explanation:
      "Globally routable address — reachable from anywhere, by anyone who can reach the port",
    collapsible: false,
  },
  {
    id: "other",
    title: "Other addresses",
    explanation: "Extra addresses that only work on some networks",
    collapsible: true,
  },
];

export interface EndpointGroupView extends EndpointGroupMeta {
  endpoints: WebRemoteEndpoint[];
}

const KNOWN_GROUP_IDS = new Set<string>(ENDPOINT_GROUPS.map((g) => g.id));

export function groupEndpoints(
  endpoints: WebRemoteEndpoint[],
): EndpointGroupView[] {
  const buckets = new Map<EndpointGroupId, WebRemoteEndpoint[]>();
  for (const e of endpoints) {
    const id: EndpointGroupId = KNOWN_GROUP_IDS.has(e.group)
      ? (e.group as EndpointGroupId)
      : "other";
    const list = buckets.get(id);
    if (list) list.push(e);
    else buckets.set(id, [e]);
  }
  return ENDPOINT_GROUPS.map((meta) => ({
    ...meta,
    endpoints: buckets.get(meta.id) ?? [],
  })).filter((g) => g.endpoints.length > 0);
}

export function composePairUrl(
  endpoint: WebRemoteEndpoint,
  pairing: WebRemotePairingInfo,
): string {
  return `${endpoint.url}${pairing.url_path}`;
}

export function browserPairingEndpoints(
  endpoints: WebRemoteEndpoint[],
): WebRemoteEndpoint[] {
  return endpoints.filter(
    (endpoint) =>
      endpoint.url.startsWith("http://") ||
      endpoint.url.startsWith("https://"),
  );
}

export function pickPrimaryEndpoint(
  endpoints: WebRemoteEndpoint[],
): WebRemoteEndpoint | null {
  const browserEndpoints = browserPairingEndpoints(endpoints);
  if (browserEndpoints.length === 0) return null;
  const recommended = browserEndpoints.find((e) => e.recommended);
  if (recommended) return recommended;
  const networked = browserEndpoints.find((e) => e.kind !== "loopback");
  return networked ?? browserEndpoints[0];
}

export function pendingSessions(
  status: WebRemoteStatus | null,
): WebRemoteSessionView[] {
  return status?.sessions.filter((s) => !s.approved) ?? [];
}

export function approvedSessions(
  status: WebRemoteStatus | null,
): WebRemoteSessionView[] {
  return status?.sessions.filter((s) => s.approved) ?? [];
}

export function connectedSessionCount(status: WebRemoteStatus | null): number {
  return status?.connected_sessions ?? 0;
}

export function newlyPendingSessionIds(
  prev: WebRemoteSessionView[],
  next: WebRemoteSessionView[],
): string[] {
  const prevPending = new Set(
    prev.filter((s) => !s.approved).map((s) => s.id),
  );
  return next
    .filter((s) => !s.approved && !prevPending.has(s.id))
    .map((s) => s.id);
}

export type DeviceKind = "phone" | "tablet" | "laptop" | "desktop" | "unknown";

export interface DeviceDescription {
  title: string;
  platform: string;
  kind: DeviceKind;
}

export function describeDevice(
  name: string | null,
  userAgent: string | null,
): DeviceDescription {
  const ua = userAgent ?? "";
  const os = detectOs(ua);
  const browser = detectBrowser(ua);
  const kind = detectKind(ua, os);
  const platform = [os.label, browser].filter(Boolean).join(" · ");
  const title =
    (name && name.trim()) ||
    (os.label ? `${os.label} device` : "Unknown device");
  return { title, platform, kind };
}

interface OsInfo {
  label: string;
  kind: DeviceKind;
}

function detectOs(ua: string): OsInfo {
  const s = ua.toLowerCase();
  if (/iphone/.test(s)) return { label: "iOS", kind: "phone" };
  if (/ipad/.test(s)) return { label: "iPadOS", kind: "tablet" };
  if (/android/.test(s)) {
    return { label: "Android", kind: /mobile/.test(s) ? "phone" : "tablet" };
  }
  if (/mac os x|macintosh/.test(s)) return { label: "macOS", kind: "laptop" };
  if (/windows/.test(s)) return { label: "Windows", kind: "desktop" };
  if (/cros/.test(s)) return { label: "ChromeOS", kind: "laptop" };
  if (/linux/.test(s)) return { label: "Linux", kind: "desktop" };
  return { label: "", kind: "unknown" };
}

function detectBrowser(ua: string): string {
  const s = ua.toLowerCase();
  // Order matters: Edge/Chrome both contain "chrome"; Safari appears in
  // Chrome UAs too, so sniff the more specific tokens first.
  if (/edg\//.test(s)) return "Edge";
  if (/firefox\//.test(s)) return "Firefox";
  if (/chrome\//.test(s)) return "Chrome";
  if (/safari\//.test(s)) return "Safari";
  return "";
}

function detectKind(ua: string, os: OsInfo): DeviceKind {
  if (os.kind !== "unknown") return os.kind;
  return /mobile/i.test(ua) ? "phone" : "unknown";
}

export function formatCountdown(ms: number): string {
  const total = Math.max(0, Math.floor(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${m}:${s.toString().padStart(2, "0")}`;
}

export function msUntil(expiresAtIso: string, now: number = Date.now()): number {
  const t = Date.parse(expiresAtIso);
  if (Number.isNaN(t)) return 0;
  return Math.max(0, t - now);
}

export function relativeTime(
  iso: string | null,
  now: number = Date.now(),
): string {
  if (!iso) return "never";
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/.test(iso)
    ? `${iso.replace(" ", "T")}Z`
    : iso;
  const t = Date.parse(normalized);
  if (Number.isNaN(t)) return "unknown";
  const diff = now - t;
  if (diff < 0) return "just now";
  const sec = Math.floor(diff / 1000);
  if (sec < 45) return "just now";
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const day = Math.floor(hr / 24);
  if (day < 7) return `${day}d ago`;
  return new Date(t).toLocaleDateString();
}

export interface PortValidation {
  valid: boolean;
  value: number | null;
  error: string | null;
}

export function validatePort(raw: string): PortValidation {
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { valid: false, value: null, error: "Enter a number." };
  }
  const n = Number(trimmed);
  if (n < 1024 || n > 65535) {
    return { valid: false, value: null, error: "Use a port between 1024 and 65535." };
  }
  return { valid: true, value: n, error: null };
}
