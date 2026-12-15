/**
 * HTTP bulk-snapshot prefetch for the web-remote client.
 *
 * `GET /api/snapshot` returns the same `AppStateSnapshot` the `get_app_state`
 * command returns, wrapped in a small versioned envelope
 * (`{ api_version, app_state, status }`). The bootstrap fires this
 * **concurrently** with the WS ticket + upgrade so the shim can answer the
 * app's first `get_app_state` from the prefetched snapshot instead of waiting
 * for a socket round-trip after React mounts — the UI paints real state as
 * early as possible.
 *
 * The endpoint is deliberately shaped as the first piece of a versioned API
 * for future non-web (native mobile) clients; see the backend module
 * `src-tauri/src/web_remote/snapshot.rs`.
 *
 * Seeding is a pure optimization: any failure resolves to `null`, and the shim
 * silently falls back to the existing WS `get_app_state` path, which remains
 * the source of truth.
 */

export interface SnapshotFetchDeps {
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export type SnapshotSeed = unknown;

const DEFAULT_TIMEOUT_MS = 8000;

export async function fetchSnapshot(
  baseUrl: string,
  getToken: () => string | null,
  deps: SnapshotFetchDeps = {},
): Promise<SnapshotSeed | null> {
  const fetchImpl = deps.fetchImpl ?? ((...a: Parameters<typeof fetch>) => fetch(...a));
  const base = baseUrl.replace(/\/+$/, "");
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), deps.timeoutMs ?? DEFAULT_TIMEOUT_MS);
  try {
    const token = getToken();
    const headers: Record<string, string> = {};
    if (token) headers.Authorization = `Bearer ${token}`;
    const res = await fetchImpl(`${base}/api/snapshot`, {
      method: "GET",
      headers,
      credentials: "include",
      cache: "no-store",
      signal: controller.signal,
    });
    if (!res.ok) return null;
    const body = (await res.json()) as {
      api_version?: unknown;
      app_state?: unknown;
    };
    if (
      body == null ||
      typeof body !== "object" ||
      body.api_version !== 1 ||
      body.app_state == null ||
      typeof body.app_state !== "object"
    ) {
      return null;
    }
    return body.app_state;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}
