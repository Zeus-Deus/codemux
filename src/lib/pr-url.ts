import type { PrRow } from "@/lib/pr-overview";
import {
  GITHUB_HOSTS,
  GITLAB_HOSTS,
  repoSlugFromUrl,
  type ProviderKind,
} from "@/lib/source-control";

export interface ParsedPrUrl {
  kind: Extract<ProviderKind, "github" | "gitlab">;
  host: string;
  slug: string;
  number: number;
}

export function hostKind(
  host: string,
  customHosts: Record<string, string> | undefined,
): ProviderKind | null {
  const bare = host.trim().toLowerCase().replace(/^www\./, "");
  if (GITHUB_HOSTS.includes(bare)) return "github";
  if (GITLAB_HOSTS.includes(bare)) return "gitlab";
  const declared = customHosts?.[bare] ?? customHosts?.[host.trim().toLowerCase()];
  if (declared === "github" || declared === "gitlab") return declared;
  return null;
}

const GITHUB_PATH = /^\/(.+?)\/(.+?)\/pull\/(\d+)(?:[/?#].*)?$/;
const GITLAB_PATH = /^\/(.+?)\/-\/merge_requests\/(\d+)(?:[/?#].*)?$/;

export function parsePrUrl(
  url: string,
  customHosts?: Record<string, string>,
): ParsedPrUrl | null {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return null;
  }
  if (parsed.protocol !== "https:" && parsed.protocol !== "http:") return null;

  const kind = hostKind(parsed.hostname, customHosts);
  if (kind !== "github" && kind !== "gitlab") return null;

  const path = parsed.pathname.replace(/\/+$/, "") + (parsed.search || parsed.hash ? "" : "");
  const full = `${path}${parsed.search}${parsed.hash}`;

  if (kind === "github") {
    const match = GITHUB_PATH.exec(full);
    if (!match) return null;
    const number = Number(match[3]);
    if (!Number.isInteger(number) || number <= 0) return null;
    return { kind, host: parsed.hostname.toLowerCase(), slug: `${match[1]}/${match[2]}`, number };
  }

  const match = GITLAB_PATH.exec(full);
  if (!match) return null;
  const number = Number(match[2]);
  if (!Number.isInteger(number) || number <= 0) return null;
  const segments = match[1].split("/").filter(Boolean);
  if (segments.length < 2) return null;
  return {
    kind,
    host: parsed.hostname.toLowerCase(),
    slug: segments.slice(-2).join("/"),
    number,
  };
}

let indexedRows: PrRow[] = [];

export function publishPrLinkIndex(rows: PrRow[]): void {
  indexedRows = rows;
}

export function _resetPrLinkIndex(): void {
  indexedRows = [];
}

function matchesHost(host: string, url: string): boolean {
  try {
    return new URL(url).hostname.toLowerCase().replace(/^www\./, "") ===
      host.toLowerCase().replace(/^www\./, "");
  } catch {
    return false;
  }
}

export function resolvePrLink(parsed: ParsedPrUrl, rows: PrRow[] = indexedRows): PrRow | null {
  const slug = parsed.slug.toLowerCase();
  return (
    rows.find(
      (row) => row.number === parsed.number &&
        (row.repo ?? "").toLowerCase() === slug && matchesHost(parsed.host, row.url),
    ) ?? null
  );
}

export function resolvePrRoot(
  parsed: ParsedPrUrl,
  rows: PrRow[] = indexedRows,
  known: { url: string; projectRoot: string }[] = [],
): string | null {
  const exact = resolvePrLink(parsed, rows);
  if (exact) return exact.projectRoot;
  const slug = parsed.slug.toLowerCase();
  const sameRepo = rows.find((row) =>
    (row.repo ?? "").toLowerCase() === slug && matchesHost(parsed.host, row.url),
  );
  if (sameRepo) return sameRepo.projectRoot;
  return known.find((k) =>
    repoSlugFromUrl(k.url)?.toLowerCase() === slug && matchesHost(parsed.host, k.url),
  )?.projectRoot ?? null;
}
