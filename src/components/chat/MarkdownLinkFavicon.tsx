import { memo, useState } from "react";
import { Globe2 } from "lucide-react";

import { trustedFaviconHost } from "@/lib/agent-chat/rich-links";
import { faviconUrlForDomain } from "@/lib/project-image";
import { useChatMarkdownStreaming } from "./chat-markdown-streaming";

const FAILURE_TTL_MS = 5 * 60 * 1000;
const FAILURE_CACHE_LIMIT = 200;

const failedFaviconHosts = new Map<string, number>();

function hasRecentlyFailed(host: string): boolean {
  const failedAt = failedFaviconHosts.get(host);
  if (failedAt === undefined) return false;
  if (Date.now() - failedAt < FAILURE_TTL_MS) return true;
  failedFaviconHosts.delete(host);
  return false;
}

function rememberFailure(host: string) {
  failedFaviconHosts.delete(host);
  failedFaviconHosts.set(host, Date.now());
  while (failedFaviconHosts.size > FAILURE_CACHE_LIMIT) {
    const oldest = failedFaviconHosts.keys().next().value;
    if (oldest === undefined) break;
    failedFaviconHosts.delete(oldest);
  }
}

export function resetFaviconFailureCache() {
  failedFaviconHosts.clear();
}

export const MarkdownLinkFavicon = memo(function MarkdownLinkFavicon({
  host,
  href,
}: Record<string, unknown>) {
  const streaming = useChatMarkdownStreaming();
  const hostname = trustedFaviconHost(host);
  const [failedHost, setFailedHost] = useState<string | null>(null);
  const showFavicon =
    hostname !== null &&
    !streaming &&
    failedHost !== hostname &&
    !hasRecentlyFailed(hostname);

  return (
    <span
      className="chat-markdown-link-favicon"
      title={typeof href === "string" ? href : undefined}
      aria-hidden="true"
    >
      {showFavicon && hostname !== null ? (
        <img
          src={faviconUrlForDomain(hostname, 32)}
          alt=""
          loading="lazy"
          draggable={false}
          className="block size-full rounded-sm"
          onError={() => {
            rememberFailure(hostname);
            setFailedHost(hostname);
          }}
        />
      ) : (
        <Globe2 className="block size-full" />
      )}
    </span>
  );
});
