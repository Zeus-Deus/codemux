import { useEffect, useState } from "react";
import {
  ChevronsUpDown,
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
  tint: ChipTint;
  className: string;
}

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

interface AttachmentChipProps {
  attachment: Attachment;
  onRemove: (id: string) => void;
  onToggleExpand?: (id: string) => void;
}

export function AttachmentChip({
  attachment,
  onRemove,
  onToggleExpand,
}: AttachmentChipProps) {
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

  const previewUrl = useImagePreviewUrl(attachment);
  const [previewFailed, setPreviewFailed] = useState(false);
  const [lightboxOpen, setLightboxOpen] = useState(false);
  const [tooltipOpen, setTooltipOpen] = useState(false);
  const showPreview =
    previewUrl !== null && !previewFailed && !metadata.isLoading;

  const { tint, className: tintClassName } = tintForAttachment(attachment);

  const chip = (
    <div
      className={cn(
        "inline-flex h-6 items-center rounded-sm text-label",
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
        <button
          type="button"
          onClick={(e) => {
            e.stopPropagation();
            setLightboxOpen(true);
          }}
          aria-label={`Expand ${metadata.label}`}
          title="Click to expand"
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
      {metadata.error && (
        <span
          className="text-caption font-semibold text-bad"
          aria-label={`error: ${metadata.error}`}
          title={metadata.error}
        >
          !
        </span>
      )}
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
