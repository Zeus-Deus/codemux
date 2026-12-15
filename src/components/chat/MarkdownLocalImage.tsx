import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from "react";
import { ImageIcon, ImageOff, Maximize2 } from "lucide-react";

import {
  ImageLightbox,
  IMAGE_LIGHTBOX_FALLBACK_CLASS,
  IMAGE_LIGHTBOX_MEDIA_CLASS,
} from "@/components/chat/ImageLightbox";
import { resolveAssetSrc } from "@/lib/asset-url";
import { basename } from "@/lib/path";
import { readChatImage, readLocalChatImage } from "@/tauri/commands";
import {
  onAgentChatReplyImagesKept,
  type RetainedReplyImage,
} from "@/tauri/events";

type ImageReader = typeof readLocalChatImage;

interface ImageCandidate {
  path: string;
  read: ImageReader;
  kept?: boolean;
}

const keptCopyWaiters = new Map<string, Set<() => void>>();
let keptCopyListener: Promise<unknown> | null = null;

function whenKeptCopyLands(path: string, onLanded: () => void): () => void {
  keptCopyListener ??= onAgentChatReplyImagesKept((paths) => {
    for (const landed of paths) {
      for (const notify of keptCopyWaiters.get(landed) ?? []) notify();
    }
  }).catch(() => null);
  const waiters = keptCopyWaiters.get(path) ?? new Set();
  waiters.add(onLanded);
  keptCopyWaiters.set(path, waiters);
  return () => {
    waiters.delete(onLanded);
    if (!waiters.size) keptCopyWaiters.delete(path);
  };
}

const blobUrlCache = new Map<string, string>();
const blobRequestCache = new Map<string, Promise<string>>();
const undecodableBlobs = new Set<string>();
const BLOB_CACHE_MAX = 64;

function revokeBlobUrl(url: string) {
  undecodableBlobs.delete(url);
  if (typeof URL.revokeObjectURL === "function") URL.revokeObjectURL(url);
}

function cacheBlobUrl(path: string, url: string) {
  const previous = blobUrlCache.get(path);
  if (previous && previous !== url) revokeBlobUrl(previous);
  blobUrlCache.delete(path);
  blobUrlCache.set(path, url);

  while (blobUrlCache.size > BLOB_CACHE_MAX) {
    const oldest = blobUrlCache.entries().next().value as
      | [string, string]
      | undefined;
    if (!oldest) break;
    blobUrlCache.delete(oldest[0]);
    revokeBlobUrl(oldest[1]);
  }
}

function requestBlobUrl({ path, read }: ImageCandidate): Promise<string> {
  const cached = blobUrlCache.get(path);
  if (cached) return Promise.resolve(cached);

  const pending = blobRequestCache.get(path);
  if (pending) return pending;

  const request = read(path)
    .then(({ bytes, media_type }) => {
      const url = URL.createObjectURL(new Blob([bytes], { type: media_type }));
      cacheBlobUrl(path, url);
      return url;
    })
    .finally(() => {
      blobRequestCache.delete(path);
    });
  blobRequestCache.set(path, request);
  return request;
}

async function settledBlobUrl(candidate: ImageCandidate): Promise<string> {
  await blobRequestCache.get(candidate.path)?.catch(() => undefined);
  return requestBlobUrl(candidate);
}

const RetainedImagesContext = createContext<ReadonlyMap<string, string> | null>(
  null,
);

export function RetainedImagesProvider({
  images,
  children,
}: {
  images: readonly RetainedReplyImage[] | undefined;
  children: ReactNode;
}) {
  const retained = useMemo(
    () =>
      images?.length
        ? new Map(images.map((image) => [image.source, image.path]))
        : null,
    [images],
  );
  return (
    <RetainedImagesContext.Provider value={retained}>
      {children}
    </RetainedImagesContext.Provider>
  );
}

function useImageCandidates(path: string, loadOriginal: boolean): readonly ImageCandidate[] {
  const retained = useContext(RetainedImagesContext)?.get(path);
  return useMemo(
    () =>
      loadOriginal
        ? [{ path, read: readLocalChatImage }]
        : retained
          ? [{ path: retained, read: readChatImage, kept: true }]
          : [],
    [path, retained, loadOriginal],
  );
}

interface SourceState {
  key: string;
  index: number;
  blob: string | null;
  failed: boolean;
  caughtUp: boolean;
}

function firstSource(
  key: string,
  candidates: readonly ImageCandidate[],
): SourceState {
  const first = candidates[0];
  return {
    key,
    index: 0,
    blob: first ? (blobUrlCache.get(first.path) ?? null) : null,
    failed: !first,
    caughtUp: false,
  };
}

function useLocalImageSource(candidates: readonly ImageCandidate[]) {
  const key = JSON.stringify(candidates.map((candidate) => candidate.path));
  const currentKey = useRef(key);
  currentKey.current = key;
  const [stored, setStored] = useState(() => firstSource(key, candidates));
  if (stored.key !== key) setStored(firstSource(key, candidates));
  const state = stored.key === key ? stored : firstSource(key, candidates);
  const candidate = candidates[state.index];

  const onError = useCallback(() => {
    if (!candidate || state.failed) return;
    const advance = () => {
      const index = state.index + 1;
      const next = candidates[index];
      setStored(
        next
          ? {
              ...state,
              index,
              blob: blobUrlCache.get(next.path) ?? null,
            }
          : { ...state, failed: true },
      );
    };
    if (state.blob) {
      if (blobUrlCache.get(candidate.path) === state.blob) {
        undecodableBlobs.add(state.blob);
      }
      advance();
      return;
    }
    void requestBlobUrl(candidate)
      .then((url) => {
        if (currentKey.current === key) setStored({ ...state, blob: url });
      })
      .catch(() => {
        if (currentKey.current === key) advance();
      });
  }, [candidate, candidates, key, state]);

  useEffect(() => {
    if (!candidate || candidate.kept || state.blob || state.failed) return;
    let cancelled = false;
    void requestBlobUrl(candidate)
      .then((url) => {
        if (cancelled || currentKey.current !== key) return;
        setStored((current) =>
          current.key === key && current.index === state.index
            ? { ...current, blob: url }
            : current,
        );
      })
      .catch(() => {
        if (cancelled || currentKey.current !== key) return;
        setStored((current) =>
          current.key === key && current.index === state.index
            ? { ...current, failed: true }
            : current,
        );
      });
    return () => { cancelled = true; };
  }, [candidate, key, state.blob, state.failed, state.index]);

  useEffect(() => {
    const kept = candidates[0];
    if (!state.failed || !kept?.kept) return;
    const load = () => {
      const cached = blobUrlCache.get(kept.path);
      if (cached && undecodableBlobs.has(cached)) return;
      (cached ? Promise.resolve(cached) : settledBlobUrl(kept))
        .then((url) => {
          if (currentKey.current === key) {
            setStored({ key, index: 0, blob: url, failed: false, caughtUp: true });
          }
        })
        .catch(() => {});
    };
    const stop = whenKeptCopyLands(kept.path, load);
    if (!state.caughtUp) {
      setStored((current) =>
        current.key === key ? { ...current, caughtUp: true } : current,
      );
      load();
    }
    return stop;
  }, [candidates, key, state.failed, state.caughtUp]);

  return {
    src:
      state.failed || !candidate
        ? null
        : (state.blob ?? (candidate.kept ? resolveAssetSrc(candidate.path, null) : null)),
    failed: state.failed,
    onError,
  };
}

export function resetLocalImageBlobCache() {
  for (const url of blobUrlCache.values()) revokeBlobUrl(url);
  blobUrlCache.clear();
  blobRequestCache.clear();
  undecodableBlobs.clear();
}

export function MarkdownLocalImage({
  path: rawPath,
  caption: rawCaption,
  children,
}: Record<string, unknown> & { children?: ReactNode }) {
  const path = typeof rawPath === "string" ? rawPath : "";
  const caption =
    typeof rawCaption === "string" && rawCaption.trim()
      ? rawCaption.trim()
      : basename(path);
  const [open, setOpen] = useState(false);
  const pathDescriptionId = useId();
  const [approval, setApproval] = useState({ path, allowed: false });
  if (approval.path !== path) setApproval({ path, allowed: false });
  const loadOriginal = approval.path === path && approval.allowed;
  const candidates = useImageCandidates(path, loadOriginal);
  const thumbnail = useLocalImageSource(candidates);
  const offerLoad = !loadOriginal && (thumbnail.failed || !thumbnail.src);

  if (!path) return null;

  return (
    <span
      className="not-prose my-3 block max-w-2xl overflow-hidden rounded-lg bg-soft"
      data-chat-local-image
      data-chat-local-image-path={path}
    >
      <button
        type="button"
        className="group block w-full cursor-zoom-in text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-focus-ring"
        aria-label={`${offerLoad ? "Load" : "Open"} ${caption}`}
        aria-describedby={offerLoad ? pathDescriptionId : undefined}
        onClick={() => {
          if (offerLoad) setApproval({ path, allowed: true });
          else setOpen(true);
        }}
      >
        <span className="flex min-h-28 max-h-72 w-full items-center justify-center overflow-hidden bg-sel">
          {offerLoad || thumbnail.failed || !thumbnail.src ? (
            <span className="flex flex-col items-center gap-2 py-10 text-muted-foreground">
              <ImageOff className="size-4 text-subtle-foreground" aria-hidden />
              <span className="text-label">
                {offerLoad ? "Load local image" : thumbnail.failed ? "Image unavailable" : "Loading image…"}
              </span>
            </span>
          ) : (
            <img
              src={thumbnail.src}
              alt={caption}
              loading="lazy"
              className="max-h-72 w-full object-contain transition-transform duration-150 group-hover:scale-[1.01]"
              onError={thumbnail.onError}
            />
          )}
        </span>
        <span className="flex min-w-0 items-center gap-2 px-3 py-2 text-label">
          <ImageIcon className="size-3.5 shrink-0 text-muted-foreground" aria-hidden />
          <span className="min-w-0 flex-1">
            <span className="block truncate font-medium text-foreground">
              {children ?? caption}
            </span>
          </span>
          <span className="flex shrink-0 items-center gap-1 text-label text-muted-foreground">
            <Maximize2 className="size-3" aria-hidden />
            {offerLoad ? "Load image" : "Expand"}
          </span>
        </span>
      </button>
      {offerLoad && (
        <span
          id={pathDescriptionId}
          role="region"
          aria-label="Original image path"
          tabIndex={0}
          className="thin-scrollbar block max-h-24 overflow-y-auto break-all px-3 pb-2 font-mono text-label text-muted-foreground"
        >
          {path}
        </span>
      )}

      <ImageLightbox
        open={open}
        onOpenChange={setOpen}
        title={caption}
        description={`Full-size preview of ${caption}`}
      >
        <ExpandedImage candidates={candidates} caption={caption} />
      </ImageLightbox>
    </span>
  );
}

function ExpandedImage({
  candidates,
  caption,
}: {
  candidates: readonly ImageCandidate[];
  caption: string;
}) {
  const image = useLocalImageSource(candidates);

  if (image.failed || !image.src) {
    return (
      <span className={IMAGE_LIGHTBOX_FALLBACK_CLASS}>
        <ImageOff className="size-4 text-subtle-foreground" aria-hidden />
        <span className="text-body">Failed to load {caption}</span>
      </span>
    );
  }

  return (
    <img
      src={image.src}
      alt={caption}
      className={IMAGE_LIGHTBOX_MEDIA_CLASS}
      onError={image.onError}
    />
  );
}
