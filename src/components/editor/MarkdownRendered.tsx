import { memo, useCallback, useMemo, useRef, useState, type ComponentProps } from "react";
import { convertFileSrc, isTauri } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { ExternalLink } from "lucide-react";
import ReactMarkdown, { type Components } from "react-markdown";
import rehypeRaw from "rehype-raw";
import rehypeSanitize, { defaultSchema, type Options as SanitizeSchema } from "rehype-sanitize";
import remarkGfm from "remark-gfm";
import type { PluggableList } from "unified";

import { dirname, isAbsoluteFsPath, isRemoteOrDataUrl, joinPath, resolveAssetSrc } from "@/lib/asset-url";
import { openExternalUrl } from "@/lib/open-url";
import { toast } from "@/lib/toast";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { ImageLightbox } from "./image-lightbox";

/**
 * react-markdown's default `urlTransform` would strip the `data:` and
 * resolved `asset:` URLs we depend on, so we override it. But because
 * `rehypeRaw` lets a document's own raw HTML through, the transform is
 * still the right place to neutralise dangerous link schemes
 * (`javascript:`, `vbscript:`) that could otherwise ride in on a raw
 * `<a href>`. Everything else — http(s), data, blob, asset, tauri,
 * relative and absolute filesystem paths — passes through untouched so
 * local image sources can be resolved. The image renderer below keeps
 * remote HTTP(S) sources out of live `<img>` elements.
 */
const DANGEROUS_URL = /^\s*(javascript|vbscript):/i;

function safeUrlTransform(url: string): string {
  return DANGEROUS_URL.test(url) ? "" : url;
}

function webUrl(value: string | undefined): URL | null {
  if (!value || !/^https?:\/\//i.test(value)) return null;
  try {
    return new URL(value);
  } catch {
    return null;
  }
}

/** OS-facing asset URLs also use HTTP(S) on some Tauri platforms. */
function externalLinkUrl(value: string | undefined): string | undefined {
  const url = webUrl(value);
  if (!url || url.origin === window.location.origin) return undefined;
  const host = url.hostname.replace(/\.+$/, "");
  if (host === "asset.localhost" || host === "tauri.localhost") return undefined;
  return url.href;
}

const FORGE_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  tagNames: defaultSchema.tagNames?.filter((tag) => tag !== "picture" && tag !== "source"),
};

const ID_PREFIX = defaultSchema.clobberPrefix ?? "";

const DRIVE_LETTERS = [..."abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ"];

/**
 * The allowlist for a document from the user's own disk. It is GitHub's
 * allowlist plus the image sources a local file legitimately uses:
 * `data:` and `blob:` images, already-converted asset URLs, and Windows
 * drive paths (`C:\x.png`), which the sanitizer would otherwise read as
 * an unknown `c:` scheme and drop.
 *
 * A local file is still not trusted to run code: a cloned repository's
 * README is somebody else's HTML, and the webview it renders into can
 * call every backend command.
 */
const LOCAL_FILE_SCHEMA: SanitizeSchema = {
  ...defaultSchema,
  // Raw <source srcset> bypasses the img component below and can fetch a
  // remote URL as soon as a local README is opened.
  tagNames: defaultSchema.tagNames?.filter((tag) => tag !== "picture" && tag !== "source"),
  protocols: {
    ...defaultSchema.protocols,
    src: [
      ...(defaultSchema.protocols?.src ?? []),
      "data",
      "blob",
      "asset",
      "tauri",
      ...DRIVE_LETTERS,
    ],
  },
};

function isRemoteImageSrc(src: string): boolean {
  const value = src.trim();
  return /^https?:/i.test(value) || /^\/\/[^/]/.test(value);
}

function isLocalAssetImageSrc(src: string): boolean {
  if (!isTauri() || !/^http:\/\/asset\.localhost(?=\/|[?#]|$)/i.test(src)) return false;
  try {
    return webUrl(convertFileSrc("/__codemux_asset_probe__"))?.origin === "http://asset.localhost";
  } catch {
    return false;
  }
}

function isNetworkOrDeviceImagePath(value: string): boolean {
  let path = value.trimStart();
  for (let depth = 0; depth < 6; depth += 1) {
    const slashes = path.replace(/\\/g, "/");
    if (slashes.startsWith("//") || slashes.startsWith("/??/")) return true;
    let decoded: string;
    try {
      decoded = decodeURIComponent(path);
    } catch {
      return false;
    }
    if (decoded === path) return false;
    path = decoded;
  }
  return true;
}

/** Tauri's asset handler decodes its path once and replaces invalid UTF-8
 * instead of failing, so an escape this check cannot decode could still name
 * a share there. */
function isUndecodableAssetPath(path: string): boolean {
  try {
    decodeURIComponent(path);
    return false;
  } catch {
    return true;
  }
}

function nativeAssetPath(src: string): string | null {
  const match = /^(?:(?:asset|tauri):\/\/localhost|http:\/\/asset\.localhost)(\/[^?#]*)/i.exec(src);
  return match?.[1] ?? null;
}

function InertImageReference({ src, alt }: { src: string; alt: string }) {
  return <span title={src}>{alt || "Image reference"}</span>;
}

function DeferredLocalImage({
  src,
  alt,
  displayPath,
  originalHref,
  onZoom,
  ...rest
}: ComponentProps<"img"> & {
  src: string;
  displayPath: string;
  originalHref: string | null;
  onZoom: (src: string, alt: string, href: string | null) => void;
}) {
  const [loaded, setLoaded] = useState(false);
  if (!loaded) {
    return (
      <button
        type="button"
        data-testid="markdown-image-load"
        className="my-2 flex max-w-full flex-col items-start gap-1 break-all text-left text-foreground underline decoration-muted-foreground underline-offset-2"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setLoaded(true);
        }}
        onAuxClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <span>{alt ? `Load local image: ${alt}` : "Load local image"}</span>
        <span className="font-mono text-label text-muted-foreground">{displayPath}</span>
      </button>
    );
  }
  return (
    <img
      {...rest}
      src={src}
      alt={alt}
      loading="lazy"
      data-testid="markdown-image"
      className="my-2 max-h-[360px] w-auto max-w-full cursor-zoom-in rounded-md border border-line object-contain"
      onClick={(event) => {
        event.preventDefault();
        event.stopPropagation();
        onZoom(src, alt ?? "", originalHref);
      }}
    />
  );
}

function RemoteImageReference({ src, alt }: { src: string; alt: string }) {
  const [confirmationOpen, setConfirmationOpen] = useState(false);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const openConfirmedImage = () => {
    void openUrl(src).catch((error) => {
      toast.error("Could not open the image", {
        description: error instanceof Error ? error.message : String(error),
      });
    });
  };

  return (
    <AlertDialog open={confirmationOpen} onOpenChange={setConfirmationOpen}>
      <button
        ref={triggerRef}
        type="button"
        className="my-2 inline-flex max-w-full items-center gap-1.5 break-all text-left text-foreground underline decoration-muted-foreground underline-offset-2"
        onClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
          setConfirmationOpen(true);
        }}
        onAuxClick={(event) => {
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        <ExternalLink className="size-4 shrink-0" aria-hidden="true" />
        {alt ? `Open remote image: ${alt}` : "Open remote image"}
      </button>
      <AlertDialogContent
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          triggerRef.current?.focus();
        }}
        onClick={(event) => event.stopPropagation()}
        onAuxClick={(event) => event.stopPropagation()}
        overlayProps={{
          onClick: (event) => event.stopPropagation(),
          onAuxClick: (event) => event.stopPropagation(),
        }}
      >
        <AlertDialogHeader>
          <AlertDialogTitle>Open remote image?</AlertDialogTitle>
          <AlertDialogDescription>
            This address will open in your system browser.
          </AlertDialogDescription>
        </AlertDialogHeader>
        <div className="select-text break-all rounded-lg bg-popover px-3 py-2 font-mono text-label text-muted-foreground">
          {src}
        </div>
        <AlertDialogFooter>
          <AlertDialogCancel>Cancel</AlertDialogCancel>
          <AlertDialogAction onClick={openConfirmedImage}>Open image</AlertDialogAction>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}

function scrollToFragment(link: Element, fragment: string): void {
  let name = fragment;
  try {
    name = decodeURIComponent(fragment);
  } catch {
    // A literal '%' rather than a URL escape.
  }
  if (!name) return;
  const root = link.closest(".markdown-rendered");
  if (!root) return;
  const anchors = Array.from(root.querySelectorAll("[id], [name]"));
  for (const candidate of [`${ID_PREFIX}${name}`, name]) {
    const target = anchors.find(
      (el) => el.id === candidate || el.getAttribute("name") === candidate,
    );
    if (target) {
      target.scrollIntoView();
      return;
    }
  }
}

interface Props {
  content: string;
  filePath?: string | null;
  /**
   * Drop the page chrome — the scroll container, the measure cap and the
   * document padding — so the rendered markdown can sit inside a dense
   * surface that owns its own scrolling and spacing (the PR description
   * in the Review panel). The markdown itself renders identically; only
   * the wrapper differs.
   */
  inline?: boolean;
  untrusted?: boolean;
}

function MarkdownRenderedImpl({
  content,
  filePath,
  inline = false,
  untrusted = false,
}: Props) {
  const [zoomed, setZoomed] = useState<{
    src: string;
    alt: string;
    href: string | null;
  } | null>(null);
  const closeZoom = useCallback(() => setZoomed(null), []);

  const remarkPlugins = useMemo(() => [remarkGfm], []);
  const rehypePlugins = useMemo<PluggableList>(
    () => [rehypeRaw, [rehypeSanitize, untrusted ? FORGE_SCHEMA : LOCAL_FILE_SCHEMA]],
    [untrusted],
  );

  const components = useMemo<Components>(
    () => ({
      img: ({ src, alt, ...rest }) => {
        const label = alt ?? "";
        if (untrusted) return label || "Image";
        let imagePath = src;
        if (src && !isRemoteOrDataUrl(src)) {
          try {
            imagePath = decodeURIComponent(src);
          } catch {
            // Raw HTML can contain a literal '%' instead of a URL escape.
          }
        }
        if (imagePath && isRemoteImageSrc(imagePath) && !isLocalAssetImageSrc(imagePath)) {
          const url = webUrl(imagePath.startsWith("//") ? `https:${imagePath}` : imagePath);
          return url
            ? <RemoteImageReference key={url.href} src={url.href} alt={label} />
            : label || "Image";
        }
        if (!imagePath) return label || "Image";

        const zoom = (resolved: string, alt: string, href: string | null) => {
          setZoomed({ src: resolved, alt, href });
        };
        if (/^(?:data|blob):/i.test(imagePath)) {
          return (
            <img
              {...rest}
              src={imagePath}
              alt={label}
              loading="lazy"
              data-testid="markdown-image"
              className="my-2 max-h-[360px] w-auto max-w-full cursor-zoom-in rounded-md border border-line object-contain"
              onClick={(event) => {
                event.preventDefault();
                event.stopPropagation();
                zoom(imagePath, label, src ?? null);
              }}
            />
          );
        }

        const assetPath = nativeAssetPath(imagePath);
        if (assetPath !== null) {
          const handlerPath = assetPath.slice(1);
          if (isUndecodableAssetPath(handlerPath) || isNetworkOrDeviceImagePath(handlerPath)) {
            return <InertImageReference src={imagePath} alt={label} />;
          }
          if (/^(?:asset|tauri):/i.test(imagePath)) {
            let registered = false;
            try {
              const scheme = imagePath.slice(0, imagePath.indexOf(":")).toLowerCase();
              registered = isTauri() && convertFileSrc("/__codemux_asset_probe__")
                .toLowerCase().startsWith(`${scheme}://localhost/`);
            } catch {
              // No registered asset endpoint in this webview.
            }
            if (!registered) return <InertImageReference src={imagePath} alt={label} />;
          } else if (!isLocalAssetImageSrc(imagePath)) {
            return <InertImageReference src={imagePath} alt={label} />;
          }
          return (
            <DeferredLocalImage
              key={imagePath}
              {...rest}
              src={imagePath}
              alt={label}
              displayPath={imagePath}
              originalHref={src ?? null}
              onZoom={zoom}
            />
          );
        }
        if (/^[a-z][a-z\d+.-]*:/i.test(imagePath) && !/^[a-z]:[\\/]/i.test(imagePath)) {
          return <InertImageReference src={imagePath} alt={label} />;
        }
        const localPath = isAbsoluteFsPath(imagePath)
          ? imagePath
          : filePath ? joinPath(dirname(filePath), imagePath) : null;
        if (!localPath || !isAbsoluteFsPath(localPath)
            || isNetworkOrDeviceImagePath(imagePath)
            || isNetworkOrDeviceImagePath(localPath)) {
          return <InertImageReference src={imagePath} alt={label} />;
        }
        const resolved = resolveAssetSrc(localPath, null);
        if (!resolved) return <InertImageReference src={imagePath} alt={label} />;
        return (
          <DeferredLocalImage
            key={resolved}
            {...rest}
            src={resolved}
            alt={label}
            displayPath={localPath}
            originalHref={src ?? null}
            onZoom={zoom}
          />
        );
      },
      a: ({ href, children, ...rest }) => {
        const fragment = href?.startsWith("#") ? href.slice(1) : null;
        const external = externalLinkUrl(href);
        return (
          <a
            {...rest}
            href={fragment === null ? external : href}
            target={external ? "_blank" : undefined}
            rel="noopener noreferrer"
            onClick={(event) => {
              event.preventDefault();
              if (fragment !== null) {
                scrollToFragment(event.currentTarget, fragment);
              } else if (external) {
                void openExternalUrl(external, { event });
              }
            }}
            onAuxClick={(event) => {
              if (event.button !== 1) return;
              event.preventDefault();
              if (external) void openExternalUrl(external, { event });
            }}
          >
            {children}
          </a>
        );
      },
    }),
    [filePath, untrusted],
  );

  const body = (
    <div
      className={
        inline ? "markdown-rendered markdown-rendered-inline" : "markdown-rendered max-w-3xl px-8 py-6"
      }
    >
      <ReactMarkdown
        remarkPlugins={remarkPlugins}
        rehypePlugins={rehypePlugins}
        components={components}
        urlTransform={safeUrlTransform}
      >
        {content}
      </ReactMarkdown>
    </div>
  );

  const overlay = zoomed ? (
    <ImageLightbox
      src={zoomed.src}
      alt={zoomed.alt}
      href={zoomed.href}
      onClose={closeZoom}
    />
  ) : null;

  if (inline) {
    return (
      <>
        {body}
        {overlay}
      </>
    );
  }

  return (
    <div className="flex-1 min-h-0 overflow-auto bg-[var(--background)]">
      {body}
      {overlay}
    </div>
  );
}

export const MarkdownRendered = memo(MarkdownRenderedImpl);
