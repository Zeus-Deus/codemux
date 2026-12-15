import { type ReactNode, useEffect, useState } from "react";
import {
  ChevronRight,
  ChevronsUpDown,
  CircleAlert,
  CircleDot,
  File as FileIcon,
  FolderOpen,
  GitPullRequest,
  Image as ImageIcon,
  MessagesSquare,
  Sparkles,
  X,
  type LucideIcon,
} from "lucide-react";

import { Spinner } from "@/components/ui/spinner";
import { Sheet, SheetTrigger } from "@/components/ui/sheet";
import { MobilePickerContent } from "@/components/mobile/mobile-sheet";
import { useMobileLayout } from "@/hooks/use-mobile-layout";
import { useRemoteConnectionStore } from "@/remote/remote-connection-store";
import {
  Tooltip,
  TooltipContent,
  TooltipTrigger,
} from "@/components/ui/tooltip";
import {
  IMAGE_LIGHTBOX_MEDIA_CLASS,
  ImageLightbox,
} from "@/components/chat/ImageLightbox";
import { cn } from "@/lib/utils";
import { sessionProviderLabel } from "@/lib/agent-chat/session-mentions";
import { utilitySummaryFallbackLabel } from "@/lib/agent-chat/session-handoff";
import type { Attachment, AttachmentKind } from "@/stores/agent-chat-store";
import { Eyebrow } from "@/components/ui/eyebrow";

/** The named tint a chip wears. The name is the contract — the classes
 *  are the current expression of it — so a chip's identity survives a
 *  token migration and is assertable without reading a class string. */
type ChipTint =
  | "neutral"
  | "muted"
  | "warning"
  | "primary"
  | "accent"
  | "merged"
  | "destructive";

interface KindConfig {
  icon: LucideIcon;
  /** Named tint, surfaced on the chip as `data-tint`. */
  tint: ChipTint;
  /** Tailwind classes — fill + ink. Neutral chips take the soft
   *  selected fill; an open issue or PR takes the open (done) tone. */
  className: string;
}

/** Per-kind visual config. Issue/PR colors are deliberately *open*
 *  state — closed/merged variants are computed at render time so the
 *  same component handles both. */
const KIND_CONFIG: Record<AttachmentKind, KindConfig> = {
  file: {
    icon: FileIcon,
    tint: "neutral",
    className: "bg-sel text-foreground",
  },
  folder: {
    icon: FolderOpen,
    tint: "neutral",
    className: "bg-sel text-foreground",
  },
  issue: {
    icon: CircleDot,
    tint: "warning",
    className: "bg-ok-soft text-ok",
  },
  pr: {
    icon: GitPullRequest,
    tint: "primary",
    className: "bg-ok-soft text-ok",
  },
  image: {
    icon: ImageIcon,
    tint: "accent",
    className: "bg-sel text-foreground",
  },
  session: {
    icon: MessagesSquare,
    tint: "primary",
    className: "bg-sel text-foreground",
  },
};

/** State-aware tint resolution. Open issues + open non-draft PRs use
 *  their accent; everything else (closed, merged, draft) gets a
 *  muted treatment so the chip strip doesn't look like a status
 *  billboard. Merged PRs get a one-off purple fallback so a merged
 *  ref is still visually distinct from a closed/draft one — matches
 *  the picker's GitMerge tint. */
function tintForAttachment(attachment: Attachment): {
  tint: ChipTint;
  className: string;
} {
  const state = attachment.metadata.state;
  if (
    attachment.kind === "session" &&
    attachment.metadata.handoffKind === "direct"
  ) {
    return attachment.metadata.summaryError === "utility_model_required"
      ? {
          tint: "warning",
          className: "bg-needs-you-soft text-needs-you",
        }
      : {
          tint: "muted",
          className: "bg-sel text-muted-foreground",
        };
  }
  if (attachment.kind === "issue" && state === "closed") {
    return {
      tint: "neutral",
      className: "bg-sel text-muted-foreground",
    };
  }
  if (attachment.kind === "pr") {
    if (state === "merged") {
      return {
        tint: "merged",
        className: "bg-sel text-chart-4",
      };
    }
    if (state === "closed" || state === "draft") {
      return {
        tint: "neutral",
        className: "bg-sel text-muted-foreground",
      };
    }
  }
  const config = KIND_CONFIG[attachment.kind];
  return { tint: config.tint, className: config.className };
}

/** Step 8 Stage 7 — rough token estimate for the tooltip preview.
 *  Heuristic: bytes/4 for code, bytes/5 for prose. Image gets a flat
 *  ~255 token estimate (3 tiles at ~85 tokens/tile per Claude's
 *  formula) — exact tile count is provider-specific so the number
 *  is intentionally a ballpark, not authoritative. Returns 0 when
 *  the attachment hasn't resolved yet so the tooltip can swap in a
 *  loading message. */
function estimateTokens(att: Attachment): number {
  if (att.kind === "image" && att.resolvedImage) {
    return 255;
  }
  if (att.resolvedContent) {
    const bytes = new TextEncoder().encode(att.resolvedContent).length;
    const label = att.metadata.label ?? "";
    const isCode =
      att.kind === "file" &&
      [
        "ts",
        "tsx",
        "rs",
        "py",
        "go",
        "js",
        "jsx",
        "java",
        "c",
        "cpp",
        "h",
      ].some((ext) => label.toLowerCase().endsWith(`.${ext}`));
    return Math.round(bytes / (isCode ? 4 : 5));
  }
  return 0;
}

/** Object URL for a staged image's in-memory bytes, so an image chip can
 *  show the actual picture instead of a generic icon — two pasted
 *  screenshots are otherwise indistinguishable in the strip.
 *
 *  The bytes already live on the attachment (`resolvedImage`, kept in
 *  memory for the optimistic user bubble), so this costs no IPC. Returns
 *  null when the bytes haven't resolved yet, the attachment isn't an
 *  image, or the environment has no object-URL support (jsdom under
 *  vitest) — callers fall back to the icon. The URL is revoked on
 *  unmount / bytes change so removing a chip doesn't leak it. */
function useImagePreviewUrl(attachment: Attachment): string | null {
  const image =
    attachment.kind === "image" ? attachment.resolvedImage : undefined;
  const [url, setUrl] = useState<string | null>(null);

  useEffect(() => {
    if (!image || typeof URL.createObjectURL !== "function") {
      setUrl(null);
      return;
    }
    let objectUrl: string;
    try {
      objectUrl = URL.createObjectURL(
        new Blob([image.bytes], { type: image.mime }),
      );
    } catch {
      setUrl(null);
      return;
    }
    setUrl(objectUrl);
    return () => {
      URL.revokeObjectURL(objectUrl);
      setUrl(null);
    };
  }, [image]);

  return url;
}

function AttachmentPreview({ attachment }: { attachment: Attachment }) {
  const preview = useImagePreviewUrl(attachment);
  const [failed, setFailed] = useState(false);
  const Icon = KIND_CONFIG[attachment.kind].icon;
  return preview && !failed
    ? <img src={preview} alt="" onError={() => setFailed(true)} />
    : <span><Icon size={17} /></span>;
}

/** Multiple photos need a visible count even when a single filename would
 * fill the row. Keep the list open while removing individual attachments. */
export function AttachmentGroup({ attachments, children }: {
  attachments: Attachment[];
  children: ReactNode;
}) {
  const mobile = useMobileLayout();
  const [open, setOpen] = useState(false);
  if (!mobile || (attachments.length === 1 && !open)) return children;

  const count = attachments.length;
  const failed = attachments.filter((a) => a.metadata.error).length;
  const kind = attachments.every((a) => a.kind === "image") ? "image" : "attachment";
  const label = `${count} ${kind}${count === 1 ? "" : "s"}`;
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button
          type="button"
          className="mobile-attachment-summary"
          aria-label={`Review ${label}${failed ? `, ${failed} failed` : ""}`}
        >
          <span className="mobile-attachment-stack" aria-hidden>
            {attachments.slice(0, failed ? 2 : 3).map((a) => <AttachmentPreview key={a.id} attachment={a} />)}
          </span>
          <span className="mr-auto">{label}</span>
          {failed > 0 && <span className="text-bad">{failed} failed</span>}
          <ChevronRight size={17} aria-hidden />
        </button>
      </SheetTrigger>
      <MobilePickerContent title="Attachments" onDismiss={() => setOpen(false)}>
        <div className="mobile-attachment-list">{children}</div>
      </MobilePickerContent>
    </Sheet>
  );
}

interface AttachmentChipProps {
  attachment: Attachment;
  onRemove: (id: string) => void;
  onRetryUpload?: () => void;
  /** Step 8 Stage 7 — PR-only: toggle the full-diff flag on the
   *  attachment. Wired by AgentChatPane.tsx; the chip just renders
   *  the affordance. Optional so non-PR call sites stay terse. */
  onToggleExpand?: (id: string) => void;
}

function MobileAttachmentError({ label, error, onRetry }: {
  label: string;
  error: string;
  onRetry?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const status = useRemoteConnectionStore((s) => s.status);
  const disconnected = status === "reconnecting" || status === "offline";
  return (
    <Sheet open={open} onOpenChange={setOpen}>
      <SheetTrigger asChild>
        <button type="button" className="text-bad" aria-label={`Attachment error for ${label}`}>
          <CircleAlert aria-hidden />
        </button>
      </SheetTrigger>
      <MobilePickerContent title={onRetry ? "Upload failed" : "Attachment error"} onDismiss={() => setOpen(false)}>
        <div className="mobile-attachment-problem">
          <p className="font-medium">{label}</p>
          <p className="text-muted-foreground">{error.replace(/^Failed to stage image: /, "")}</p>
          {onRetry ? (
            <button
              type="button"
              className="mobile-primary"
              disabled={disconnected}
              onClick={() => {
                setOpen(false);
                onRetry();
              }}
            >
              {disconnected ? "Reconnect to retry" : "Retry upload"}
            </button>
          ) : <p>Remove this attachment and choose it again.</p>}
        </div>
      </MobilePickerContent>
    </Sheet>
  );
}

/** Compact chip rendered in the strip above the composer textarea
 *  when an attachment is staged: a tinted chip with an × to remove it.
 *
 *  Stage 1 only exercises `kind: "file"` end-to-end — the other kinds
 *  render via the same component so Stages 2–6 can flip their flows
 *  on without touching this file. */
export function AttachmentChip({
  attachment,
  onRemove,
  onRetryUpload,
  onToggleExpand,
}: AttachmentChipProps) {
  const mobile = useMobileLayout();
  const Icon =
    attachment.kind === "session" &&
    attachment.metadata.handoffKind === "summary"
      ? Sparkles
      : KIND_CONFIG[attachment.kind].icon;
  const { metadata } = attachment;
  const isTruncatedFile =
    attachment.kind === "file" &&
    metadata.isTruncated === true &&
    typeof metadata.lineCount === "number";
  const lineCountLabel =
    typeof metadata.lineCount === "number" && !isTruncatedFile
      ? `${metadata.lineCountLowerBound ? "≥" : ""}${metadata.lineCount}L`
      : null;
  const truncationLabel = isTruncatedFile
    ? metadata.lineCountLowerBound
      ? `preview/≥${metadata.lineCount}L`
      : `preview/${metadata.lineCount}L`
    : null;
  const tokenEstimate = estimateTokens(attachment);
  const showExpand =
    attachment.kind === "pr" &&
    typeof onToggleExpand === "function" &&
    !metadata.isLoading;
  const expandActive = metadata.expandFullDiff === true;
  const expandTooltip = expandActive ? "Show filenames only" : "Show full diff";

  // Image chips lead with a live thumbnail of the pasted/picked image.
  // `previewFailed` covers a decode error on an otherwise-valid blob so a
  // bad image degrades to the icon rather than a broken-image glyph.
  const previewUrl = useImagePreviewUrl(attachment);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  // Controlled so the hover preview can be forced shut while the lightbox
  // is up — otherwise the tooltip floats over the expanded image.
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const showPreview =
    previewUrl !== null && !previewFailed && !metadata.isLoading;

  const { tint, className: tintClassName } = tintForAttachment(attachment);

  const chip = (
    <div
      className={cn(
        // A soft-filled chip; the per-kind tint below sets fill and ink.
        "inline-flex h-6 items-center rounded-sm text-label",
        // With a thumbnail the preview is inset by 2px, so it reads as a
        // picture inside the chip.
        showPreview ? "h-7 gap-2 py-0.5 pr-2 pl-0.5" : "gap-1.5 px-2",
        tintClassName,
      )}
      role="status"
      aria-label={`${attachment.kind} attachment: ${metadata.label}`}
      data-attachment-kind={attachment.kind}
      data-tint={tint}
      data-truncated={isTruncatedFile || undefined}
      data-expanded={expandActive || undefined}
      data-preview={showPreview || undefined}
    >
      {metadata.isLoading ? (
        <Spinner
          className="size-3"
          aria-hidden
          data-testid="attachment-chip-spinner"
        />
      ) : showPreview ? (
        // A staged image is inspectable before it is sent: thumbnail and
        // label together are one zoom target that opens the same lightbox
        // the transcript uses, so a paste can be checked without sending it
        // first. The 30px thumbnail alone would be too small a hit area.
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setLightboxOpen(true);
          }}
          aria-label={`Expand ${metadata.label}`}
          title={mobile ? undefined : "Click to expand"}
          data-testid="attachment-chip-preview-trigger"
          className="flex min-w-0 cursor-zoom-in items-center gap-2 rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-current"
        >
          <img
            src={previewUrl}
            alt=""
            aria-hidden
            data-testid="attachment-chip-thumbnail"
            className="h-6 w-7.5 shrink-0 rounded-sm object-cover"
            onError={() => setPreviewFailed(true)}
          />
          <span className="max-w-50 truncate">{metadata.label}</span>
        </button>
      ) : (
        <Icon className="size-3" aria-hidden />
      )}
      {!showPreview && (
        <span className="max-w-50 truncate">{metadata.label}</span>
      )}
      {attachment.kind === "session" &&
        !metadata.isLoading &&
        metadata.handoffKind && (
          <Eyebrow className="text-current" data-testid="session-handoff-kind">
            {metadata.handoffKind === "summary" ? "Summary" : "Direct"}
          </Eyebrow>
        )}
      {lineCountLabel && (
        <span className="text-caption text-subtle-foreground" aria-hidden>
          {lineCountLabel}
        </span>
      )}
      {truncationLabel && (
        <span
          className="text-micro text-subtle-foreground"
          aria-hidden
          data-testid="attachment-chip-truncation"
        >
          {truncationLabel}
        </span>
      )}
      {metadata.error && (mobile ? (
        <MobileAttachmentError label={metadata.label} error={metadata.error} onRetry={onRetryUpload} />
      ) : (
        <span
          className="text-caption font-semibold text-bad"
          aria-label={`error: ${metadata.error}`}
          title={metadata.error}
        >
          !
        </span>
      ))}
      {showExpand && (
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            onToggleExpand?.(attachment.id);
          }}
          className={cn(
            "ml-0.5 rounded-sm p-0.5 transition-[background-color] duration-100 hover:bg-line-strong",
            expandActive && "bg-line-strong",
          )}
          aria-label={expandTooltip}
          aria-pressed={expandActive}
          title={expandTooltip}
          data-testid="attachment-chip-expand"
        >
          <ChevronsUpDown className="size-3" />
        </button>
      )}
      <button
        type="button"
        onClick={(e) => {
          e.stopPropagation();
          onRemove(attachment.id);
        }}
        className="-mr-1 ml-0.5 rounded-sm p-0.5 transition-[background-color] duration-100 hover:bg-line-strong"
        aria-label={`Remove ${metadata.label}`}
      >
        <X className="size-3" />
      </button>
      {/* Portals its content, so it costs the chip row no layout. */}
      {showPreview && previewUrl && (
        <ImageLightbox
          open={lightboxOpen}
          onOpenChange={setLightboxOpen}
          title={metadata.label}
        >
          <img
            src={previewUrl}
            alt={metadata.label}
            data-testid="attachment-chip-lightbox-image"
            className={IMAGE_LIGHTBOX_MEDIA_CLASS}
          />
        </ImageLightbox>
      )}
    </div>
  );

  if (mobile) return chip;
  return (
    <Tooltip
      open={tooltipOpen && !lightboxOpen}
      onOpenChange={setTooltipOpen}
    >
      <TooltipTrigger asChild>{chip}</TooltipTrigger>
      <TooltipContent
        side="top"
        data-testid="attachment-chip-tooltip"
        className="flex-col items-start gap-0.5 py-2"
      >
        {/* The 30px chip thumbnail only carries colour/shape; hover
            gives a preview big enough to actually read. */}
        {showPreview && (
          <img
            src={previewUrl}
            alt=""
            aria-hidden
            data-testid="attachment-chip-tooltip-preview"
            className="mb-1 max-h-45 max-w-65 rounded-sm object-contain"
          />
        )}
        <div className="max-w-65 truncate font-mono text-label">
          {metadata.label}
        </div>
        <div className="text-caption text-muted-foreground">
          {metadata.isLoading
            ? "Resolving…"
            : tokenEstimate > 0
              ? `~${tokenEstimate.toLocaleString()} tokens`
              : "—"}
        </div>
        {attachment.kind === "file" &&
          typeof metadata.lineCount === "number" && (
          <div className="text-caption text-muted-foreground">
            {metadata.lineCountLowerBound ? "At least " : ""}
            {metadata.lineCount.toLocaleString()} lines
            {typeof metadata.bytes === "number"
              ? ` · ${metadata.bytes.toLocaleString()} bytes`
              : ""}
          </div>
        )}
        {attachment.kind === "image" &&
          typeof metadata.bytes === "number" && (
          <div className="text-caption text-muted-foreground">
            {(metadata.bytes / 1024).toLocaleString(undefined, {
              maximumFractionDigits: 1,
            })}{" "}
            KB
          </div>
        )}
        {showPreview && (
          <div className="text-caption text-muted-foreground">Click to expand</div>
        )}
        {attachment.kind === "session" && (
          <>
            <div className="text-caption text-muted-foreground">
              {metadata.sourceProvider
                ? sessionProviderLabel(metadata.sourceProvider)
                : "Agent chat"}
              {typeof metadata.includedMessageCount === "number" &&
              typeof metadata.messageCount === "number"
                ? ` · ${metadata.includedMessageCount}/${metadata.messageCount} messages`
                : ""}
            </div>
            <div className="text-caption text-muted-foreground">
              {metadata.handoffKind === "summary"
                ? `Utility summary${metadata.summaryCached ? " · cached" : ""}`
                : utilitySummaryFallbackLabel(metadata.summaryError)}
            </div>
            {metadata.handoffKind === "summary" &&
              metadata.summarizerModel && (
                <div className="max-w-70 truncate font-mono text-micro text-subtle-foreground">
                  {metadata.summarizerModel}
                  {metadata.summarizerEffort
                    ? ` · ${metadata.summarizerEffort}`
                    : ""}
                </div>
              )}
            {metadata.fullHistoryAvailable && (
              <div className="text-caption text-muted-foreground">
                Full visible history available on demand
              </div>
            )}
          </>
        )}
      </TooltipContent>
    </Tooltip>
  );
}
