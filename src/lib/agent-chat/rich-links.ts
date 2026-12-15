export const CHAT_LINK_FAVICON_TAG = "chat-link-favicon";
export const CHAT_LINK_LEADING_CLASS = "chat-markdown-link-leading";

interface HastNode {
  type: string;
  tagName?: string;
  value?: string;
  properties?: Record<string, unknown>;
  children?: HastNode[];
}

export function externalWebLinkHost(href: unknown): string | null {
  if (typeof href !== "string") return null;
  try {
    const url = new URL(href);
    if (url.protocol !== "http:" && url.protocol !== "https:") return null;
    return url.hostname || null;
  } catch {
    return null;
  }
}

const TRUSTED_FAVICON_HOSTS = new Set([
  "bitbucket.org",
  "crates.io",
  "developer.mozilla.org",
  "docs.codemux.org",
  "docs.rs",
  "github.com",
  "gitlab.com",
  "npmjs.com",
  "platform.openai.com",
  "stackoverflow.com",
]);

export function trustedFaviconHost(host: unknown): string | null {
  if (typeof host !== "string") return null;
  const normalized = host.toLowerCase().replace(/\.$/, "");
  return TRUSTED_FAVICON_HOSTS.has(normalized) ? normalized : null;
}

function leadingTextLength(text: string): number {
  const protocol = /^(?:https?:\/\/)/i.exec(text)?.[0];
  if (protocol) return protocol.length;
  const [firstCodePoint] = text;
  return firstCodePoint?.length ?? 0;
}

function faviconNode(host: string, href: string): HastNode {
  return {
    type: "element",
    tagName: CHAT_LINK_FAVICON_TAG,
    properties: { host, href },
    children: [],
  };
}

function leadingSpan(children: HastNode[]): HastNode {
  return {
    type: "element",
    tagName: "span",
    properties: { className: [CHAT_LINK_LEADING_CLASS] },
    children,
  };
}

const OPAQUE_LABEL_TAGS = new Set([
  "code",
  "kbd",
  "samp",
  "img",
  "picture",
  "svg",
  "video",
]);

function attachLeadingFavicon(container: HastNode, favicon: HastNode): boolean {
  const children = container.children;
  const firstChild = children?.[0];
  if (!children || !firstChild) return false;

  if (firstChild.type === "text" && typeof firstChild.value === "string") {
    if (!firstChild.value) return false;
    const leadingLength = leadingTextLength(firstChild.value);
    const rest = firstChild.value.slice(leadingLength);
    children.splice(
      0,
      1,
      leadingSpan([favicon, { type: "text", value: firstChild.value.slice(0, leadingLength) }]),
      ...(rest ? [{ type: "text", value: rest } satisfies HastNode] : []),
    );
    return true;
  }

  if (firstChild.type === "element" && !OPAQUE_LABEL_TAGS.has(firstChild.tagName ?? "")) {
    return attachLeadingFavicon(firstChild, favicon);
  }

  return false;
}

function decorateExternalLink(node: HastNode, host: string, href: string) {
  const favicon = faviconNode(host, href);
  if (attachLeadingFavicon(node, favicon)) return;

  const [firstChild, ...remainingChildren] = node.children ?? [];
  node.children = firstChild
    ? [leadingSpan([favicon, firstChild]), ...remainingChildren]
    : [favicon];
}

function visit(node: HastNode) {
  if (node.type === "element" && node.tagName === "a") {
    const href = node.properties?.href;
    const host = externalWebLinkHost(href);
    if (host) {
      if (typeof node.properties?.title !== "string") {
        node.properties = {
          ...node.properties,
          title: node.properties?.href,
        };
      }
      decorateExternalLink(node, host, String(href));
    }
  }

  for (const child of node.children ?? []) visit(child);
}

export function rehypeRichExternalLinks() {
  return (tree: HastNode) => visit(tree);
}
